/**
 * The app's side of the screen sharing socket to its own server (1490): the
 * one link through which viewers' sealed bytes reach `ScreenShareSessions`.
 *
 * The first thing sent on every connection is the app's proof, and a new one
 * follows every few minutes: the server checks the latest when a viewer opens.
 * Nothing from the server is acted on before it answers `attached`. When the server refuses
 * the proof, or another program takes the link over, that is shown at this
 * machine (`onLink`) and tried again later, never in a tight loop.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- one random id in a plain class, outside any Effect.
import * as NodeCrypto from "node:crypto";

import {
  decodeScreenShareHostFrame,
  encodeScreenShareHostFrame,
  isScreenShareSessionId,
  SCREEN_SHARE_ASK_ID_PATTERN,
  SCREEN_SHARE_CLOSE_REFUSED,
  SCREEN_SHARE_HOST_PROOF_RENEW_MS,
  SCREEN_SHARE_THUMBPRINT_PATTERN,
  type ScreenShareEndReason,
  type ScreenShareHostLink,
  type ScreenShareHostOutbound,
  type ScreenShareHostStatus,
  type ScreenShareReadiness,
  type ScreenShareSetupAck,
  type ScreenShareViewerDevice,
} from "@specweave-studio/contracts";

import type { ScreenShareHostAccess } from "./screenShareTakeBack.logic.ts";

import { parseViewerMachine } from "./screenShareViewerName.logic.ts";

/** A WebSocket, as little of one as the link needs. */
export interface HostSocket {
  readonly send: (data: string | Uint8Array) => void;
  readonly close: () => void;
  onOpen: (() => void) | null;
  onMessage: ((data: string | Uint8Array) => void) | null;
  onClose: ((code: number, reason: string) => void) | null;
}

/** Where the server's host socket is and what opens it. */
export type ScreenShareHostTarget =
  | { readonly url: string; readonly proof: string }
  /** 2018: a Linux machine's service signs a nonce of the server's instead; null when it cannot. */
  | { readonly url: string; readonly sign: (nonce: string) => string | null };

export interface ScreenShareHostDeps {
  /** Where the server's host socket is right now and the proof to open it with; null when there is no server yet. */
  readonly target: () => Promise<ScreenShareHostTarget | null>;
  /** A new proof for the link that is already open; null when none can be made right now. */
  readonly proof: () => Promise<string | null>;
  readonly open: (url: string) => HostSocket;
  readonly after: (ms: number, run: () => void) => () => void;
  readonly sessions: {
    readonly status: () => ScreenShareHostStatus;
    readonly opened: (
      sid: string,
      environmentId: string,
      device: ScreenShareViewerDevice,
      /** 2101: how long the device's session on this machine still lasts, when the server said. */
      sessionLeftMs?: number,
    ) => void;
    readonly received: (sid: string, payload: Uint8Array) => void;
    readonly closed: (sid: string, reason?: ScreenShareEndReason) => void;
    readonly disconnected: () => void;
  };
  readonly onLink: (link: ScreenShareHostLink) => void;
  /** What this Mac still needs (1519), sent with the status; undefined before the first check. */
  readonly readiness?: () => ScreenShareReadiness | undefined;
  /**
   * A person's approved device asks the person here to finish setting up
   * (1519). Only a reminder may follow: nothing is turned on or granted.
   *
   * 2081: `id` names the ask, and what this returns is answered to a server
   * that named it. With this given, the status says that asks are answered.
   */
  readonly onSetupRequest?: (
    device: ScreenShareViewerDevice,
    id: string,
  ) => ScreenShareSetupAck | undefined;
  /**
   * 2101: the devices let in without asking, and taking one's access back for another device of the
   * owner. With this given, the status says that both are answered.
   */
  readonly access?: ScreenShareHostAccess;
  /** 2081: the server took this link, each time, after the status went out. */
  readonly onAttached?: () => void;
}

/** Waits between tries after an ordinary drop. */
export const HOST_RETRY_MS = [2_000, 4_000, 8_000, 15_000, 30_000] as const;
/** After the server refused the proof, or another program took the link. */
export const HOST_REFUSED_RETRY_MS = 60_000;

/**
 * The reasons the server's relay ends a session with on its own (1490 AC-12). Anything else in a
 * `closed` reads as the viewer leaving, so the server cannot write the app's own outcomes
 * (a denial, a wrong code) into the session list.
 */
const RELAY_END_REASONS: ReadonlySet<ScreenShareEndReason> = new Set<ScreenShareEndReason>([
  "device_removed",
  "protocol_error",
  "viewer_silent",
  "handshake_failed",
  "time_limit",
]);

const endReasonOf = (value: unknown): ScreenShareEndReason | undefined =>
  typeof value === "string" && RELAY_END_REASONS.has(value as ScreenShareEndReason)
    ? (value as ScreenShareEndReason)
    : undefined;

/**
 * The device in an `open`, or null when it does not read. Only the fields this
 * app knows are kept; a machine that does not read is dropped, not the device.
 */
const deviceOf = (value: unknown): ScreenShareViewerDevice | null => {
  if (typeof value !== "object" || value === null) return null;
  const device = value as Record<string, unknown>;
  if (
    typeof device.thumbprint !== "string" ||
    typeof device.label !== "string" ||
    typeof device.shortId !== "string" ||
    (device.kind !== "connect" && device.kind !== "phone") ||
    (device.claimedLabel !== undefined && typeof device.claimedLabel !== "string")
  )
    return null;
  const machine = parseViewerMachine(device.machine);
  return {
    thumbprint: device.thumbprint,
    label: device.label,
    ...(device.standIn === true ? { standIn: true as const } : {}),
    ...(device.claimedLabel === undefined ? {} : { claimedLabel: device.claimedLabel }),
    shortId: device.shortId,
    kind: device.kind,
    ...(machine === undefined ? {} : { machine }),
    // 1958: only `true` counts as the server's proven machine link; anything else is no link.
    ...(device.linked === true ? { linked: true as const } : {}),
  };
};

export class ScreenShareHost {
  private socket: HostSocket | null = null;
  private attached = false;
  private stopped = true;
  private tries = 0;
  private cancelRetry: (() => void) | null = null;
  private cancelRenew: (() => void) | null = null;
  private link: ScreenShareHostLink = "connecting";
  /** 2018: set on a link that is opened by signing; `asked` while one challenge is owed. */
  private signer: { readonly sign: (nonce: string) => string | null; asked: boolean } | null = null;
  private readonly deps: ScreenShareHostDeps;

  constructor(deps: ScreenShareHostDeps) {
    this.deps = deps;
  }

  get state(): ScreenShareHostLink {
    return this.link;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.cancelRenew?.();
    this.cancelRenew = null;
    const socket = this.socket;
    this.socket = null;
    this.attached = false;
    socket?.close();
  }

  /** Sends the app's proof again after a while, for as long as this socket is the link. */
  private renewLater(socket: HostSocket): void {
    this.cancelRenew?.();
    this.cancelRenew = this.deps.after(SCREEN_SHARE_HOST_PROOF_RENEW_MS, () => {
      this.cancelRenew = null;
      if (this.signer !== null) {
        this.askChallenge(socket);
        return this.renewLater(socket);
      }
      void this.deps
        .proof()
        .catch(() => null)
        .then((proof) => {
          if (this.socket !== socket || !this.attached) return;
          // No proof to send is not a reason to drop the link: the server drops it
          // by itself once the last one no longer holds.
          if (proof !== null)
            socket.send(JSON.stringify({ t: "hello", proof } satisfies ScreenShareHostOutbound));
          this.renewLater(socket);
        });
    });
  }

  /** 2018: asks for the one nonce this link signs next. */
  private askChallenge(socket: HostSocket): void {
    if (this.signer !== null) this.signer.asked = true;
    socket.send(JSON.stringify({ t: "system_hello", v: 1 } satisfies ScreenShareHostOutbound));
  }

  /** 2018: one signature per `system_hello`: the server cannot collect more of them. */
  private challenged(nonce: unknown): void {
    const { signer, socket } = this;
    if (signer === null || socket === null || !signer.asked) return;
    signer.asked = false;
    const sig = typeof nonce === "string" ? signer.sign(nonce) : null;
    // Nothing to answer with: the server drops the link by itself, as with a proof that ran out.
    if (sig !== null)
      socket.send(JSON.stringify({ t: "system_proof", sig } satisfies ScreenShareHostOutbound));
  }

  /** Bytes for the viewer of `sid`. Dropped when the link is down: the session ends with it. */
  send(sid: string, payload: Uint8Array): void {
    if (this.attached) this.socket?.send(encodeScreenShareHostFrame(sid, payload));
  }

  close(sid: string, reason: ScreenShareEndReason): void {
    this.tell({ t: "close", sid, reason });
  }

  /** Tells the server whether sharing is on, possible and busy. Call whenever one of them changes. */
  publishStatus(): void {
    const readiness = this.deps.readiness?.();
    this.tell({
      t: "status",
      status: {
        ...this.deps.sessions.status(),
        ...(readiness === undefined ? {} : { readiness }),
        ...(this.deps.onSetupRequest === undefined ? {} : { answersAsks: true }),
        arbitrates: true,
        ...(this.deps.access === undefined ? {} : { takesBack: true }),
      },
    });
  }

  /** 2081: tells the server what became of an ask. False when no link is up: nothing was sent. */
  ackSetup(id: string, state: ScreenShareSetupAck): boolean {
    if (!this.attached || this.socket === null) return false;
    this.tell({ t: "setup_ack", id, state });
    return true;
  }

  /** 2101. A take-back that does not read, or fails, is answered as not saved: never as done. */
  private askedAboutAccess(message: Record<string, unknown>): void {
    const { access } = this.deps;
    const { id, thumbprint } = message;
    if (access === undefined || typeof id !== "string") return;
    if (message.t === "access_request")
      return this.tell({ t: "access", id, devices: access.list() });
    const by = (message.by ?? {}) as Record<string, unknown>;
    let saved = false;
    if (
      typeof thumbprint === "string" &&
      SCREEN_SHARE_THUMBPRINT_PATTERN.test(thumbprint) &&
      typeof by.label === "string" &&
      typeof by.shortId === "string"
    ) {
      try {
        saved = access.takeBack(thumbprint, {
          label: by.label.slice(0, 512),
          shortId: by.shortId.slice(0, 32),
        });
      } catch {
        // Not saved: the server goes on refusing the device and asks again.
      }
    }
    this.tell({ t: "taken_back", id, saved });
  }

  private tell(message: ScreenShareHostOutbound): void {
    if (this.attached) this.socket?.send(JSON.stringify(message));
  }

  private setLink(link: ScreenShareHostLink): void {
    if (this.link === link) return;
    this.link = link;
    this.deps.onLink(link);
  }

  private retry(ms: number): void {
    if (this.stopped) return;
    this.cancelRetry?.();
    this.cancelRetry = this.deps.after(ms, () => {
      this.cancelRetry = null;
      void this.connect();
    });
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.socket !== null) return;
    let target: Awaited<ReturnType<ScreenShareHostDeps["target"]>> = null;
    try {
      target = await this.deps.target();
    } catch {
      target = null;
    }
    if (this.stopped || this.socket !== null) return;
    if (target === null) {
      this.tries += 1;
      return this.retry(HOST_RETRY_MS[Math.min(this.tries, HOST_RETRY_MS.length) - 1]!);
    }
    const socket = this.deps.open(target.url);
    this.socket = socket;
    this.attached = false;
    this.signer = "sign" in target ? { sign: target.sign, asked: false } : null;
    const mine = () => this.socket === socket;
    socket.onOpen = () => {
      if (!mine()) return;
      if ("sign" in target) return this.askChallenge(socket);
      const { proof } = target;
      socket.send(JSON.stringify({ t: "hello", proof } satisfies ScreenShareHostOutbound));
    };
    socket.onMessage = (data) => {
      if (mine()) this.heard(data);
    };
    socket.onClose = (code, reason) => {
      if (!mine()) return;
      this.socket = null;
      this.cancelRenew?.();
      this.cancelRenew = null;
      const wasAttached = this.attached;
      this.attached = false;
      if (wasAttached) this.deps.sessions.disconnected();
      if (this.stopped) return;
      // A proof that ran out is an ordinary drop: the next try carries a new one.
      if (code === SCREEN_SHARE_CLOSE_REFUSED && !(wasAttached && reason === "proof_stale")) {
        this.setLink("refused");
        return this.retry(HOST_REFUSED_RETRY_MS);
      }
      if (code === 1012 && reason === "replaced") {
        this.setLink("replaced");
        return this.retry(HOST_REFUSED_RETRY_MS);
      }
      // A link that was up and dropped starts over quickly; one that never came up backs off.
      this.tries = wasAttached ? 1 : this.tries + 1;
      if (this.link === "attached") this.setLink("connecting");
      this.retry(HOST_RETRY_MS[Math.min(this.tries, HOST_RETRY_MS.length) - 1]!);
    };
  }

  private heard(data: string | Uint8Array): void {
    const { sessions } = this.deps;
    if (typeof data !== "string") {
      if (!this.attached) return;
      const frame = decodeScreenShareHostFrame(data);
      if (frame !== null) sessions.received(frame.sid, frame.payload);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const message = parsed as Record<string, unknown>;
    if (message.t === "attached") {
      if (this.attached) return;
      this.attached = true;
      this.tries = 0;
      this.setLink("attached");
      if (this.socket !== null) this.renewLater(this.socket);
      this.publishStatus();
      this.deps.onAttached?.();
      return;
    }
    if (message.t === "challenge") return this.challenged(message.nonce);
    // Before the server said `attached` it has not accepted this app: nothing else counts.
    if (!this.attached) return;
    // An ask to set up carries no session: it only leaves a reminder here.
    if (message.t === "setup_request") {
      const device = deviceOf(message.device);
      if (device === null) return;
      // A server before 2081 names no ask and expects no answer; the reminder still needs a name.
      const named =
        typeof message.id === "string" && SCREEN_SHARE_ASK_ID_PATTERN.test(message.id)
          ? message.id
          : null;
      const state = this.deps.onSetupRequest?.(device, named ?? NodeCrypto.randomUUID());
      if (named !== null && state !== undefined) this.ackSetup(named, state);
      return;
    }
    if (message.t === "access_request" || message.t === "take_back")
      return this.askedAboutAccess(message);
    if (typeof message.sid !== "string" || !isScreenShareSessionId(message.sid)) return;
    if (message.t === "closed") return sessions.closed(message.sid, endReasonOf(message.reason));
    if (message.t !== "open" || typeof message.environmentId !== "string") return;
    const device = deviceOf(message.device);
    if (device === null) return;
    const left = message.sessionLeftMs;
    sessions.opened(
      message.sid,
      message.environmentId,
      device,
      typeof left === "number" && Number.isFinite(left) && left >= 0 ? left : undefined,
    );
  }
}
