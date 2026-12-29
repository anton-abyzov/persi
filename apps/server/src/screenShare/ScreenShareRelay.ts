/**
 * Screen sharing (1490), the server's part: it passes a session's bytes
 * between a viewer's socket and the socket of this machine's own app, and
 * reads none of them. Who may open either socket is decided before this is
 * reached (`ScreenShareHttp.ts`); whether a session may start is decided by
 * the app, which holds the switch, the grants and the keys.
 *
 * The relay keeps its own promises, whatever the app on the other socket does:
 * a viewer's bytes only reach the host and the other way round; a handshake is
 * one hello, one challenge and one proof, each small, in that order and inside
 * a deadline; a viewer sends small records only; a session has a longest life;
 * one device opens a bounded number of sessions; a slow reader costs a bounded
 * amount of memory; and when either end goes the other hears of it at once.
 */
import {
  decodeScreenShareHostFrame,
  encodeScreenShareHostFrame,
  SCREEN_SHARE_CLOSE_ENDED,
  SCREEN_SHARE_CLOSE_REFUSED,
  SCREEN_SHARE_COOLDOWN_WINDOW_MS,
  SCREEN_SHARE_HANDSHAKE_MS,
  SCREEN_SHARE_MAX_BUFFER_BYTES,
  SCREEN_SHARE_MAX_CONTROL_BYTES,
  SCREEN_SHARE_MAX_MESSAGE_BYTES,
  SCREEN_SHARE_MAX_VIEWER_RECORD_BYTES,
  SCREEN_SHARE_PLATFORM_MAX,
  SCREEN_SHARE_PROMPT_MS,
  SCREEN_SHARE_RELAY_MAX_CONCURRENT,
  SCREEN_SHARE_RELAY_OPENS,
  SCREEN_SHARE_RELAY_SLACK_MS,
  SCREEN_SHARE_SESSION_MAX_MS,
  SCREEN_SHARE_ASK_HELD_MAX,
  SCREEN_SHARE_ASK_HELD_MS,
  SCREEN_SHARE_ASK_ID_PATTERN,
  SCREEN_SHARE_ASK_SETUP_ACK_MS,
  SCREEN_SHARE_ASK_SETUP_EVERY_MS,
  SCREEN_SHARE_WIRE,
  SCREEN_SHARE_WORD_MAX,
  SCREEN_SHARE_ACCESS_MAX,
  SCREEN_SHARE_ACCESS_WAIT_MS,
  SCREEN_SHARE_TAKE_BACKS_MAX,
  ScreenShareAccessDevice,
  type ScreenShareHostSilence,
  type ScreenShareTakeBackResult,
  type ScreenShareAskSetupResult,
  type ScreenShareAskState,
  type ScreenShareEndReason,
  type ScreenShareHostInbound,
  type ScreenShareHostStatus,
  type ScreenShareMachineReadiness,
  type ScreenShareReadiness,
  type ScreenShareSetupAck,
  type ScreenShareStatus,
  type ScreenShareViewerDevice,
  type ScreenShareViewerOpened,
} from "@specweave-studio/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off - a synchronous random id; the relay is a plain class.
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";

import { ScreenShareTakeBacks, type ScreenShareTakeBack } from "./ScreenShareTakeBacks.ts";

/** The hello, the challenge and the proof must all have gone by inside this. */
export const RELAY_HANDSHAKE_MS = SCREEN_SHARE_HANDSHAKE_MS + SCREEN_SHARE_RELAY_SLACK_MS;
/** After the proof, the app must say something sealed (asking, or live) inside this. */
export const RELAY_FIRST_WORD_MS = SCREEN_SHARE_RELAY_SLACK_MS;
/** The longest a session lives here: the asking, the code, the session's own limit. */
export const RELAY_SESSION_MS =
  RELAY_HANDSHAKE_MS +
  2 * SCREEN_SHARE_PROMPT_MS +
  SCREEN_SHARE_SESSION_MAX_MS +
  SCREEN_SHARE_RELAY_SLACK_MS;

/**
 * What an app's socket is closed with while this machine's screen service hosts (2018). The
 * service keeps the place for as long as it runs, so trying again soon changes nothing.
 */
export const SYSTEM_HOST_ATTACHED = "system_host";

/** One end of a socket, as the relay uses it. */
export interface ScreenSharePeer {
  readonly sendText: (text: string) => void;
  readonly sendBinary: (bytes: Uint8Array) => void;
  readonly close: (code: number, reason: string) => void;
  /** Bytes accepted by `send*` that the other end has not taken yet. */
  readonly bufferedBytes: () => number;
}

/**
 * What each side may send next. The viewer: hello, then proof, then sealed
 * records. The host: one challenge once the hello passed, then sealed records.
 */
const VIEWER_ORDER = [SCREEN_SHARE_WIRE.hello, SCREEN_SHARE_WIRE.proof] as const;

const OFF: ScreenShareHostStatus = { enabled: false, supported: false, busy: false };

const isHostStatus = (value: unknown): value is ScreenShareHostStatus => {
  if (typeof value !== "object" || value === null) return false;
  const status = value as Record<string, unknown>;
  return (
    typeof status.enabled === "boolean" &&
    typeof status.supported === "boolean" &&
    typeof status.busy === "boolean"
  );
};

/** The app's readiness (1519), kept only when every field has its type; else dropped. */
const readinessOf = (value: unknown): ScreenShareReadiness | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const readiness = value as Record<string, unknown>;
  const { screenRecording, control, controlList, controlWasAllowed, platform, reason } = readiness;
  if (
    typeof screenRecording !== "boolean" ||
    (control !== null && (typeof control !== "string" || control.length > 40)) ||
    typeof controlList !== "string" ||
    controlList.length > 40 ||
    typeof controlWasAllowed !== "boolean" ||
    (platform !== undefined &&
      (typeof platform !== "string" || platform.length > SCREEN_SHARE_PLATFORM_MAX)) ||
    (reason !== undefined && (typeof reason !== "string" || reason.length > SCREEN_SHARE_WORD_MAX))
  )
    return undefined;
  return {
    screenRecording,
    control,
    controlList,
    controlWasAllowed,
    ...(platform === undefined ? {} : { platform }),
    ...(reason === undefined ? {} : { reason }),
  };
};

const isSetupAck = (value: unknown): value is ScreenShareSetupAck =>
  value === "queued" || value === "shown" || value === "cannot";

/** Whether a machine that reported `readiness` still lacks a step a person there could take. */
const somethingMissing = (status: ScreenShareHostStatus, readiness: ScreenShareReadiness) =>
  !(status.enabled && readiness.screenRecording && readiness.control === null);

/** The most asks the relay remembers at once; the oldest goes first. */
const ASKS_KEPT = 64;

/** How an ask the relay waits on ended: the app's answer, no answer in time, or the app going. */
type AskEnd = ScreenShareSetupAck | "no_answer" | "gone";

/** One device's latest ask (2081). `sent` until the app answers it. */
interface Ask {
  readonly id: string;
  readonly at: number;
  state: "sent" | "queued" | "shown";
  seenAt?: number;
  /** Ends the wait of the request that sent it; null once it was answered or timed out. */
  settle: ((end: AskEnd) => void) | null;
  /** What that request is told. A second press while it waits gets the same answer. */
  answer: Promise<ScreenShareAskSetupResult> | null;
}

/** Reasons a refusal may carry before a session exists; anything else reads as ended. */
const REFUSALS: ReadonlySet<string> = new Set([
  "off",
  "busy",
  "cooldown",
  "unsupported",
  "no_host",
  "no_permission",
  "denied",
  "prompt_timeout",
]);

/** The words the app may put in a close: lower-case letters and underscores, nothing else. */
const REASON = /^[a-z_]{1,32}$/;

interface Session {
  readonly sid: string;
  readonly thumbprint: string;
  readonly viewer: ScreenSharePeer;
  /** How many of `VIEWER_ORDER` the viewer has sent. */
  viewerStep: number;
  challenged: boolean;
  /** The app sent a sealed record since the proof. */
  hostSpoke: boolean;
  /** Cancels the deadline of the stage the session is in, and its longest life. */
  cancelStage: () => void;
  cancelLife: () => void;
}

/** This machine's app, or the screen service of a Linux machine (2018), which outranks it. */
export type ScreenShareHostRank = "app" | "system";

interface Host<Standing> {
  readonly peer: ScreenSharePeer;
  readonly rank: ScreenShareHostRank;
  /** What the routes kept of the app's latest proof, to check again when a viewer opens. Never the proof. */
  standing: Standing;
  /** Null until the app said where it stands: an app that just attached is not yet "off". */
  status: ScreenShareHostStatus | null;
}

/** How long the relay leaves a host alone that could not save a take-back, before it asks again. */
export const TAKE_BACK_RETRY_MS = 30_000;
/** The most questions about access that may wait on a host at once: every take-back, and room for people's own. */
const ACCESS_WAITS_MAX = SCREEN_SHARE_TAKE_BACKS_MAX + 32;

const readAccessDevice = Schema.decodeUnknownOption(ScreenShareAccessDevice);

/** The host's list, or null when any part of it does not read: a list with gaps is not shown. */
const accessListOf = (value: unknown): ReadonlyArray<ScreenShareAccessDevice> | null => {
  if (!Array.isArray(value) || value.length > SCREEN_SHARE_ACCESS_MAX) return null;
  const devices = value.flatMap((item) => {
    const device = readAccessDevice(item);
    return device._tag === "Some" ? [device.value] : [];
  });
  return devices.length === value.length ? devices : null;
};

/** How a question to the host ended: its answer, or why there is none. */
type AccessEnd =
  | { readonly devices: unknown }
  | { readonly saved: boolean }
  | ScreenShareHostSilence;

export interface ScreenShareRelayOptions {
  /** 2101: the devices refused here until the host confirmed that their grants are gone. */
  readonly takeBacks?: ScreenShareTakeBacks;
  readonly newSessionId?: () => string;
  readonly maxBufferBytes?: number;
  /** Runs `run` once after `ms`; the result cancels it. */
  readonly after?: (ms: number, run: () => void) => () => void;
  readonly now?: () => number;
}

export class ScreenShareRelay<Standing = unknown> {
  private host: Host<Standing> | null = null;
  private readonly sessions = new Map<string, Session>();
  private readonly newSessionId: () => string;
  private readonly maxBufferBytes: number;
  private readonly after: (ms: number, run: () => void) => () => void;
  private readonly now: () => number;
  /** Per device thumbprint: when it opened sessions lately. */
  private readonly opens = new Map<string, Array<number>>();
  /**
   * Per device thumbprint: when the limit of `SCREEN_SHARE_ASK_SETUP_EVERY_MS` started (1519).
   * 2081: that is when the app answered the ask, or when it was sent to an app that never answers.
   */
  private readonly asks = new Map<string, number>();
  /** Per device thumbprint: its latest ask to an app that answers (2081). */
  private readonly sent = new Map<string, Ask>();
  /** Per device thumbprint: an ask kept for an app that is not open (2081). */
  private readonly held = new Map<
    string,
    { readonly device: ScreenShareViewerDevice; readonly at: number }
  >();

  private readonly takeBacks: ScreenShareTakeBacks;
  /** 2101: questions the attached host has not answered, by id. They end with its link. */
  private readonly accessWaits = new Map<string, (end: AccessEnd) => void>();
  /**
   * 2101: the last take-back the attached host was told of, by device. An answer after the wait
   * still counts; one to an earlier question about that device does not.
   */
  private readonly told = new Map<string, string>();
  /** 2101: devices the attached host is asked about again after a while. One timer each. */
  private readonly retries = new Map<string, () => void>();

  constructor(options: ScreenShareRelayOptions = {}) {
    this.takeBacks =
      options.takeBacks ?? new ScreenShareTakeBacks({ read: () => null, write: () => {} });
    this.newSessionId = options.newSessionId ?? (() => NodeCrypto.randomUUID());
    this.maxBufferBytes = options.maxBufferBytes ?? SCREEN_SHARE_MAX_BUFFER_BYTES;
    this.after =
      options.after ??
      ((ms, run) => {
        // @effect-diagnostics-next-line globalTimers:off - a plain class; the timer is cancelled when the session ends.
        const timer = setTimeout(run, ms);
        // A waiting deadline is no reason to keep the server from stopping.
        timer.unref();
        return () => clearTimeout(timer);
      });
    // @effect-diagnostics-next-line globalDate:off - a plain class outside any Effect fiber.
    this.now = options.now ?? (() => Date.now());
  }

  status(): ScreenShareStatus {
    const status = this.host?.status ?? OFF;
    return {
      host: this.host !== null,
      enabled: status.enabled,
      supported: status.supported,
      busy: status.busy || this.sessions.size > 0,
    };
  }

  /**
   * What this machine still needs before it can be viewed and controlled
   * (1519), for a person's approved device. States only.
   *
   * 2081: with `thumbprint`, also where that device's own ask stands. Never another device's.
   */
  readiness(thumbprint?: string): ScreenShareMachineReadiness {
    const ask = thumbprint === undefined ? undefined : this.askState(thumbprint);
    const mine = ask === undefined ? {} : { ask };
    const host = this.host;
    if (host === null) return { app: "not_running", supported: false, enabled: false, ...mine };
    if (host.status === null)
      return { app: "connecting", supported: false, enabled: false, ...mine };
    const { supported, enabled, readiness } = host.status;
    return {
      app: "attached",
      supported,
      enabled,
      ...(readiness === undefined ? {} : { readiness }),
      ...mine,
    };
  }

  private askState(thumbprint: string): ScreenShareAskState | undefined {
    const now = this.now();
    const held = this.held.get(thumbprint);
    if (held !== undefined && now - held.at < SCREEN_SHARE_ASK_HELD_MS)
      return { state: "held", at: held.at };
    const ask = this.sent.get(thumbprint);
    if (ask === undefined || ask.state === "sent" || now - ask.at >= SCREEN_SHARE_ASK_HELD_MS)
      return undefined;
    return {
      state: ask.state,
      at: ask.at,
      ...(ask.seenAt === undefined ? {} : { seenAt: ask.seenAt }),
    };
  }

  /**
   * Asks the person at this machine to finish setting it up (1519). It grants
   * and changes nothing: the app keeps a reminder that opens its own settings.
   * One ask per device in `SCREEN_SHARE_ASK_SETUP_EVERY_MS`.
   *
   * 2081: the answer says what the app did with it. The limit starts when the app answers, so an
   * ask that was lost can be sent again at once. An app that is not open gets it when it opens.
   */
  askSetup(device: ScreenShareViewerDevice): Promise<ScreenShareAskSetupResult> {
    const host = this.host;
    const now = this.now();
    this.forgetOldAsks(now);
    const stamped = this.asks.get(device.thumbprint);
    const tooSoon = (): Promise<ScreenShareAskSetupResult> =>
      Promise.resolve({
        asked: false,
        reason: "too_soon",
        retryInMs: Math.max(0, SCREEN_SHARE_ASK_SETUP_EVERY_MS - (now - (stamped ?? now))),
      });
    if (host === null || host.status === null)
      // The limit holds while the app is closed too: an ask it already took is not kept twice.
      return stamped === undefined ? Promise.resolve(this.hold(device, now)) : tooSoon();
    // A machine that cannot share its screen has nothing setup could fix: no notice goes up.
    // The answer uses a reason every viewer can read; the card's next reading says why.
    if (!host.status.supported) return Promise.resolve({ asked: false, reason: "nothing_missing" });
    const readiness = host.status.readiness;
    // An app from before 1519 would drop the ask, so it is not sent.
    if (readiness === undefined) return Promise.resolve({ asked: false, reason: "old_app" });
    if (!somethingMissing(host.status, readiness))
      return Promise.resolve({ asked: false, reason: "nothing_missing" });
    if (stamped !== undefined) return tooSoon();
    // A second press while the app is still being waited on joins the first: one ask, one
    // notification, and the limit starts when the app answers it.
    const waiting = this.sent.get(device.thumbprint);
    if (waiting !== undefined && waiting.settle !== null && waiting.answer !== null)
      return waiting.answer;
    this.held.delete(device.thumbprint);
    return this.send(host, device, now);
  }

  private forgetOldAsks(now: number): void {
    for (const [thumbprint, at] of this.asks)
      if (now - at >= SCREEN_SHARE_ASK_SETUP_EVERY_MS) this.asks.delete(thumbprint);
    for (const [thumbprint, held] of this.held)
      if (now - held.at >= SCREEN_SHARE_ASK_HELD_MS) this.held.delete(thumbprint);
    for (const [thumbprint, ask] of this.sent)
      if (ask.settle === null && now - ask.at >= SCREEN_SHARE_ASK_HELD_MS)
        this.sent.delete(thumbprint);
  }

  /** Keeps the ask for when the app opens. A full list keeps what it has and says only "not open". */
  private hold(device: ScreenShareViewerDevice, now: number): ScreenShareAskSetupResult {
    if (!this.held.has(device.thumbprint)) {
      if (this.held.size >= SCREEN_SHARE_ASK_HELD_MAX)
        return { asked: false, reason: "not_running" };
      this.held.set(device.thumbprint, { device, at: now });
    }
    return { asked: false, reason: "not_running", delivery: "held" };
  }

  private send(
    host: Host<Standing>,
    device: ScreenShareViewerDevice,
    now: number,
  ): Promise<ScreenShareAskSetupResult> {
    const id = this.newSessionId();
    const inbound: ScreenShareHostInbound = { t: "setup_request", device, id };
    this.sent.get(device.thumbprint)?.settle?.("gone");
    this.sent.delete(device.thumbprint);
    if (host.status?.answersAsks !== true) {
      // An app from before 2081 shows one notification per ask and never answers: the limit
      // starts at the send, as it always did, or a Mac could be filled with notices.
      this.asks.set(device.thumbprint, now);
      host.peer.sendText(JSON.stringify(inbound));
      return Promise.resolve({ asked: true });
    }
    const ask: Ask = { id, at: now, state: "sent", settle: null, answer: null };
    while (this.sent.size >= ASKS_KEPT) {
      const oldest = this.sent.entries().next().value;
      if (oldest === undefined) break;
      oldest[1].settle?.("gone");
      this.sent.delete(oldest[0]);
    }
    this.sent.set(device.thumbprint, ask);
    const answer = new Promise<ScreenShareAskSetupResult>((resolve) => {
      const cancel = this.after(SCREEN_SHARE_ASK_SETUP_ACK_MS, () => ask.settle?.("no_answer"));
      ask.settle = (end) => {
        ask.settle = null;
        cancel();
        if (end === "queued" || end === "shown") return resolve({ asked: true, delivery: end });
        // The ask stays known after `no_answer`: an answer that comes late still counts.
        if (end !== "no_answer" && this.sent.get(device.thumbprint) === ask)
          this.sent.delete(device.thumbprint);
        resolve(
          end === "gone"
            ? { asked: false, reason: "not_running" }
            : { asked: false, reason: "not_running", delivery: end },
        );
      };
    });
    ask.answer = answer;
    host.peer.sendText(JSON.stringify(inbound));
    return answer;
  }

  /** The attached app's answer to an ask this relay sent. Anything else is dropped. */
  private acked(id: string, state: ScreenShareSetupAck): void {
    for (const [thumbprint, ask] of this.sent) {
      if (ask.id !== id) continue;
      if (state === "cannot") {
        // Only a first answer can be "cannot"; after "queued" it would only hide a kept reminder.
        if (ask.state === "sent") {
          if (ask.settle !== null) ask.settle("cannot");
          else this.sent.delete(thumbprint);
        }
        return;
      }
      const now = this.now();
      // The limit starts here: the app has the ask.
      if (ask.state === "sent") this.asks.set(thumbprint, now);
      if (state === "shown" && ask.state !== "shown") ask.seenAt = now;
      if (ask.state !== "shown") ask.state = state;
      ask.settle?.(state);
      return;
    }
  }

  /** The app went: nobody waits on it any longer. What it queued it still has, so that is kept. */
  private hostGone(): void {
    // The next link is told again of every take-back that was not confirmed on this one.
    this.told.clear();
    for (const cancel of this.retries.values()) cancel();
    this.retries.clear();
    for (const settle of this.accessWaits.values()) settle("not_running");
    for (const [thumbprint, ask] of this.sent) {
      if (ask.state === "sent" && ask.settle === null) this.sent.delete(thumbprint);
      ask.settle?.("gone");
    }
  }

  /** An app that opened and still lacks something gets the asks kept for it. */
  private sendHeld(host: Host<Standing>): void {
    const status = host.status;
    if (this.held.size === 0 || status === null || !status.supported) return;
    if (status.readiness === undefined || !somethingMissing(status, status.readiness)) return;
    const now = this.now();
    this.forgetOldAsks(now);
    for (const [thumbprint, held] of this.held) {
      this.held.delete(thumbprint);
      if (!this.asks.has(thumbprint)) void this.send(host, held.device, now);
    }
  }

  /**
   * 2101: the devices the host lets in without asking, or why it did not say. For a person's
   * approved device only, as every caller of this class.
   */
  async access(): Promise<ReadonlyArray<ScreenShareAccessDevice> | ScreenShareHostSilence> {
    const end = await this.askHost((id) => ({ t: "access_request", id }));
    if (typeof end === "string") return end;
    return ("devices" in end ? accessListOf(end.devices) : null) ?? "no_answer";
  }

  /** The devices refused here until the host confirms. */
  waitingTakeBacks(): ReadonlyArray<ScreenShareTakeBack> {
    return this.takeBacks.list();
  }

  /**
   * 2101: takes back all that one device was allowed. It is refused here first, and its session
   * ends; then the host deletes its grants. Only the host's word that it saved that lifts the
   * refusal, and then a person there is asked about the device again.
   */
  async takeBack(entry: ScreenShareTakeBack): Promise<ScreenShareTakeBackResult> {
    // With a full list it is not refused here, and only the host's own word can still do it.
    const kept = this.takeBacks.add(entry);
    // The host hears first, so its own list says why the session ended.
    const answer = this.tellTakeBack(entry);
    for (const session of this.sessions.values())
      if (session.thumbprint === entry.thumbprint) this.end(session.sid, "grant_removed", true);
    const end = await answer;
    if (typeof end === "object" && "saved" in end && end.saved) return { state: "taken_back" };
    const reason =
      typeof end === "string" ? end : "saved" in end ? ("not_saved" as const) : "no_answer";
    return { state: kept ? "waiting" : "failed", reason };
  }

  private async tellTakeBack({ thumbprint, by }: ScreenShareTakeBack): Promise<AccessEnd> {
    let asked: string | undefined;
    const end = await this.askHost((id) => {
      asked = id;
      // This question takes the place of an earlier one, and of a retry that waits.
      this.stopRetry(thumbprint);
      this.told.set(thumbprint, id);
      return { t: "take_back", id, thumbprint, by };
    });
    if (end === "no_answer" && (asked === undefined || this.told.get(thumbprint) === asked))
      this.tellAgain(thumbprint);
    return end;
  }

  private stopRetry(thumbprint: string): void {
    this.retries.get(thumbprint)?.();
    this.retries.delete(thumbprint);
  }

  /** Asks the attached host once more after a while, unless it confirmed by then. */
  private tellAgain(thumbprint: string): void {
    if (this.host === null || this.retries.has(thumbprint)) return;
    if (!this.takeBacks.has(thumbprint)) return;
    const cancel = this.after(TAKE_BACK_RETRY_MS, () => {
      this.retries.delete(thumbprint);
      this.told.delete(thumbprint);
      this.tellTakeBacks();
    });
    this.retries.set(thumbprint, cancel);
  }

  /** Every take-back this host was not told of on this link, or could not save. */
  private tellTakeBacks(): void {
    this.takeBacks.flush();
    for (const entry of this.takeBacks.list())
      if (!this.told.has(entry.thumbprint) && !this.retries.has(entry.thumbprint))
        void this.tellTakeBack(entry);
  }

  private askHost(question: (id: string) => ScreenShareHostInbound): Promise<AccessEnd> {
    const host = this.host;
    if (host === null || host.status === null) return Promise.resolve("not_running");
    if (host.status.takesBack !== true) return Promise.resolve("old_app");
    if (this.accessWaits.size >= ACCESS_WAITS_MAX) return Promise.resolve("no_answer");
    const id = NodeCrypto.randomUUID();
    return new Promise((resolve) => {
      const cancel = this.after(SCREEN_SHARE_ACCESS_WAIT_MS, () =>
        this.accessWaits.get(id)?.("no_answer"),
      );
      this.accessWaits.set(id, (end) => {
        this.accessWaits.delete(id);
        cancel();
        resolve(end);
      });
      host.peer.sendText(JSON.stringify(question(id)));
    });
  }

  /** The attached host's answer to a question of this link. Anything else is dropped. */
  private answered(envelope: Record<string, unknown>): void {
    const { id } = envelope;
    if (typeof id !== "string") return;
    if (envelope.t === "access") {
      this.accessWaits.get(id)?.({ devices: envelope.devices });
      return;
    }
    const thumbprint = [...this.told].find(([, told]) => told === id)?.[0];
    if (thumbprint === undefined) return;
    this.told.delete(thumbprint);
    const saved = envelope.saved === true;
    if (saved) {
      this.stopRetry(thumbprint);
      this.takeBacks.clear(thumbprint);
    } else this.tellAgain(thumbprint);
    this.accessWaits.get(id)?.({ saved });
  }

  /** What the routes kept of the attached app's latest proof, for them to check again. */
  hostStanding(): Standing | undefined {
    return this.host?.standing;
  }

  /** Whether the machine's screen service hosts: no app takes its place while it does (2018). */
  systemHostAttached(): boolean {
    return this.host?.rank === "system";
  }

  /** Drops the attached app (its proof no longer holds) and ends its sessions. */
  dropHost(reason: string): void {
    const host = this.host;
    if (host === null) return;
    this.host = null;
    this.hostGone();
    this.endAll("no_host");
    host.peer.close(SCREEN_SHARE_CLOSE_REFUSED, reason);
  }

  /**
   * The app's socket, once the routes accepted its proof. A new one replaces
   * the old (the app restarted), and the old one's sessions end. Returns what
   * to call with what arrives on it.
   *
   * 2018: a screen service also takes the place of an app, but an app never
   * takes a service's. Then the app's socket is closed and nothing changes.
   */
  attachHost(
    peer: ScreenSharePeer,
    standing: Standing,
    rank: ScreenShareHostRank = "app",
  ): {
    /** A newer proof from the same app, already checked by the routes. */
    readonly reprove: (standing: Standing) => void;
    /** Drops this app, if it is still the one attached: its newer proof did not hold. */
    readonly drop: (reason: string) => void;
    readonly text: (message: string) => void;
    readonly binary: (message: Uint8Array) => void;
    readonly closed: () => void;
  } {
    const previous = this.host;
    if (previous !== null) {
      if (previous.rank === "system" && rank === "app") {
        const refuse = () => peer.close(SCREEN_SHARE_CLOSE_REFUSED, SYSTEM_HOST_ATTACHED);
        const nothing = () => {};
        refuse();
        return { reprove: nothing, drop: refuse, text: nothing, binary: nothing, closed: nothing };
      }
      this.hostGone();
      this.endAll("no_host");
      if (previous.rank === rank) previous.peer.close(1012, "replaced");
      else previous.peer.close(SCREEN_SHARE_CLOSE_REFUSED, SYSTEM_HOST_ATTACHED);
    }
    const host: Host<Standing> = { peer, rank, standing, status: null };
    this.host = host;
    const attached: ScreenShareHostInbound = { t: "attached" };
    peer.sendText(JSON.stringify(attached));
    const current = () => this.host === host;
    return {
      reprove: (next) => {
        if (current()) host.standing = next;
      },
      drop: (reason) => {
        if (current()) this.dropHost(reason);
        else peer.close(SCREEN_SHARE_CLOSE_REFUSED, reason);
      },
      text: (message) => {
        if (!current()) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(message);
        } catch {
          return;
        }
        if (typeof parsed !== "object" || parsed === null) return;
        const envelope = parsed as Record<string, unknown>;
        if (envelope.t === "status" && isHostStatus(envelope.status)) {
          const readiness = readinessOf(envelope.status.readiness);
          host.status = {
            enabled: envelope.status.enabled,
            supported: envelope.status.supported,
            busy: envelope.status.busy,
            ...(readiness === undefined ? {} : { readiness }),
            ...(envelope.status.answersAsks === true ? { answersAsks: true } : {}),
            ...(envelope.status.arbitrates === true ? { arbitrates: true } : {}),
            ...(envelope.status.takesBack === true ? { takesBack: true } : {}),
          };
          // Only a person at the machine turns sharing off and on again.
          if (!envelope.status.enabled) this.takeBacks.startAfresh();
          if (host.status.takesBack === true) this.tellTakeBacks();
          // Turned off while a session runs: the app ends it too, this is the belt.
          if (!envelope.status.enabled) this.endAll("turned_off");
          // Nothing left to set up, or nothing setup could fix: an answered ask has nothing more
          // to say, and one kept for this app is not sent later for something that changed since.
          if (
            !host.status.supported ||
            (readiness !== undefined && !somethingMissing(host.status, readiness))
          ) {
            for (const [thumbprint, ask] of this.sent)
              if (ask.settle === null) this.sent.delete(thumbprint);
            this.held.clear();
          }
          this.sendHeld(host);
        } else if (
          envelope.t === "setup_ack" &&
          typeof envelope.id === "string" &&
          SCREEN_SHARE_ASK_ID_PATTERN.test(envelope.id) &&
          isSetupAck(envelope.state)
        ) {
          this.acked(envelope.id, envelope.state);
        } else if (envelope.t === "access" || envelope.t === "taken_back") {
          this.answered(envelope);
        } else if (
          envelope.t === "close" &&
          typeof envelope.sid === "string" &&
          typeof envelope.reason === "string" &&
          REASON.test(envelope.reason)
        ) {
          this.end(envelope.sid, envelope.reason as ScreenShareEndReason, false);
        }
      },
      binary: (message) => {
        if (!current()) return;
        const frame = decodeScreenShareHostFrame(message);
        if (frame === null) return;
        const session = this.sessions.get(frame.sid);
        if (session === undefined) return;
        if (!this.fromHost(session, frame.payload)) {
          this.end(frame.sid, "protocol_error", true);
          return;
        }
        if (frame.payload[0] === SCREEN_SHARE_WIRE.sealed && !session.hostSpoke) {
          session.hostSpoke = true;
          session.cancelStage();
        }
        if (!this.forward(session.viewer, frame.payload))
          this.end(frame.sid, "viewer_silent", true);
      },
      closed: () => {
        if (!current()) return;
        this.host = null;
        this.hostGone();
        this.endAll("no_host");
      },
    };
  }

  /**
   * A viewer's socket, already known to belong to a person's approved device.
   * Refused here only for what the server can see; the app decides the rest.
   */
  openViewer(
    peer: ScreenSharePeer,
    device: ScreenShareViewerDevice,
    environmentId: string,
    /** 2101: how long the device's session here still lasts. */
    sessionLeftMs?: number,
  ):
    | { readonly refused: ScreenShareEndReason }
    | {
        readonly sid: string;
        readonly binary: (message: Uint8Array) => void;
        /** A viewer has nothing to say in text: any text ends its session. */
        readonly text: () => void;
        /** Ends the session with a server-known reason (e.g. device removed) and tells both sides. */
        readonly end: (reason: ScreenShareEndReason) => void;
        readonly closed: () => void;
      } {
    // 2101: taken back from a distance, whether or not the host has heard of it yet.
    if (this.takeBacks.has(device.thumbprint)) return { refused: "grant_removed" };
    // The list did not read, so this device may have been on it. Nobody gets in on a guess.
    if (!this.takeBacks.healthy) return { refused: "refusals_lost" };
    const host = this.host;
    // An app that attached a moment ago and has not said where it stands is not there yet.
    if (host === null || host.status === null) return { refused: "no_host" };
    if (!host.status.supported) return { refused: "unsupported" };
    if (!host.status.enabled) return { refused: "off" };
    if (host.status.arbitrates === true) {
      if (this.sessions.size >= SCREEN_SHARE_RELAY_MAX_CONCURRENT) return { refused: "busy" };
      let deviceTotal = 0;
      let deviceHandshaking = 0;
      for (const active of this.sessions.values()) {
        if (active.thumbprint !== device.thumbprint) continue;
        deviceTotal += 1;
        if (!active.hostSpoke) deviceHandshaking += 1;
      }
      if (deviceHandshaking >= 1 || deviceTotal >= 2) return { refused: "busy" };
    } else if (host.status.busy || this.sessions.size > 0) return { refused: "busy" };
    if (!this.mayOpen(device.thumbprint)) return { refused: "cooldown" };
    const sid = this.newSessionId();
    const session: Session = {
      sid,
      thumbprint: device.thumbprint,
      viewer: peer,
      viewerStep: 0,
      challenged: false,
      hostSpoke: false,
      cancelStage: this.after(RELAY_HANDSHAKE_MS, () => this.end(sid, "handshake_failed", true)),
      cancelLife: this.after(RELAY_SESSION_MS, () => this.end(sid, "time_limit", true)),
    };
    this.sessions.set(sid, session);
    const opened: ScreenShareViewerOpened = { t: "open", sid, environmentId };
    peer.sendText(JSON.stringify(opened));
    const inbound: ScreenShareHostInbound = {
      t: "open",
      sid,
      environmentId,
      device,
      ...(sessionLeftMs === undefined ? {} : { sessionLeftMs }),
    };
    host.peer.sendText(JSON.stringify(inbound));
    return {
      sid,
      binary: (message) => {
        const live = this.host;
        if (live === null || this.sessions.get(sid) !== session) return;
        const step = session.viewerStep;
        if (!this.fromViewer(session, message)) {
          this.end(sid, "protocol_error", true);
          return;
        }
        if (step < VIEWER_ORDER.length && session.viewerStep === VIEWER_ORDER.length) {
          // The proof went by: the app now has a moment to say it is asking, or live.
          session.cancelStage();
          session.cancelStage = this.after(RELAY_FIRST_WORD_MS, () =>
            this.end(sid, "handshake_failed", true),
          );
        }
        if (!this.forward(live.peer, encodeScreenShareHostFrame(sid, message)))
          this.end(sid, "protocol_error", true);
      },
      text: () => {
        if (this.sessions.get(sid) === session) this.end(sid, "protocol_error", true);
      },
      end: (reason) => {
        if (this.sessions.get(sid) === session) this.end(sid, reason, true);
      },
      closed: () => {
        if (this.sessions.get(sid) !== session) return;
        this.forget(session);
        this.tellHostClosed(sid);
      },
    };
  }

  /** Counts an open for this device; false once it opened too many lately. */
  private mayOpen(thumbprint: string): boolean {
    const now = this.now();
    for (const [key, times] of this.opens) {
      const recent = times.filter((at) => now - at < SCREEN_SHARE_COOLDOWN_WINDOW_MS);
      if (recent.length === 0) this.opens.delete(key);
      else this.opens.set(key, recent);
    }
    const mine = this.opens.get(thumbprint) ?? [];
    if (mine.length >= SCREEN_SHARE_RELAY_OPENS) return false;
    this.opens.set(thumbprint, [...mine, now]);
    return true;
  }

  private forget(session: Session): void {
    session.cancelStage();
    session.cancelLife();
    this.sessions.delete(session.sid);
  }

  private fromViewer(session: Session, message: Uint8Array): boolean {
    const type = message[0];
    if (session.viewerStep < VIEWER_ORDER.length) {
      // The proof waits for the challenge it answers.
      if (type === SCREEN_SHARE_WIRE.proof && !session.challenged) return false;
      if (type !== VIEWER_ORDER[session.viewerStep]) return false;
      if (message.length > SCREEN_SHARE_MAX_CONTROL_BYTES) return false;
      session.viewerStep += 1;
      return true;
    }
    // Sealed records from a viewer are words (seen this frame, show that display): small.
    return (
      type === SCREEN_SHARE_WIRE.sealed &&
      message.length > 1 &&
      message.length <= SCREEN_SHARE_MAX_VIEWER_RECORD_BYTES
    );
  }

  private fromHost(session: Session, message: Uint8Array): boolean {
    const type = message[0];
    if (type === SCREEN_SHARE_WIRE.challenge) {
      if (session.challenged || session.viewerStep !== 1) return false;
      if (message.length > SCREEN_SHARE_MAX_CONTROL_BYTES) return false;
      session.challenged = true;
      return true;
    }
    // Nothing is sealed before the viewer's proof went by.
    return (
      type === SCREEN_SHARE_WIRE.sealed &&
      session.viewerStep === VIEWER_ORDER.length &&
      message.length > 1 &&
      message.length <= SCREEN_SHARE_MAX_MESSAGE_BYTES
    );
  }

  private forward(to: ScreenSharePeer, bytes: Uint8Array): boolean {
    if (to.bufferedBytes() + bytes.length > this.maxBufferBytes) return false;
    to.sendBinary(bytes);
    return true;
  }

  private tellHostClosed(sid: string, reason?: ScreenShareEndReason): void {
    const inbound: ScreenShareHostInbound =
      reason === undefined ? { t: "closed", sid } : { t: "closed", sid, reason };
    this.host?.peer.sendText(JSON.stringify(inbound));
  }

  /** Ends one session. `tellHost` is false when the host asked for it. */
  private end(sid: string, reason: ScreenShareEndReason, tellHost: boolean): void {
    const session = this.sessions.get(sid);
    if (session === undefined) return;
    this.forget(session);
    session.viewer.close(
      REFUSALS.has(reason) ? SCREEN_SHARE_CLOSE_REFUSED : SCREEN_SHARE_CLOSE_ENDED,
      reason,
    );
    if (tellHost) this.tellHostClosed(sid, reason);
  }

  private endAll(reason: ScreenShareEndReason): void {
    for (const sid of this.sessions.keys()) this.end(sid, reason, true);
  }
}
