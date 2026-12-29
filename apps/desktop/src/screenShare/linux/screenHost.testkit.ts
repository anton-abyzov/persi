// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Test doubles over in-memory streams and a folder of their own.
/**
 * The Linux screen service with the two programs it talks to faked at their
 * wires (2018): a broker that speaks the real frames, and this machine's
 * server on the real host socket messages. Everything between is the real
 * code, with a clock that moves only when told.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import {
  decodeScreenShareHostFrame,
  encodeScreenShareHostFrame,
} from "@specweave-studio/contracts";
import {
  newSystemHostNonce,
  signSystemHostProof,
  verifySystemHostProof,
} from "@specweave-studio/shared/systemHostProof";

import type { HostSocket } from "../ScreenShareHost.ts";
import type { ScreenShareSessions } from "../screenShareSession.logic.ts";
import { connect, ENV, SID, START, type Device, type Rig } from "../screenShareSession.testkit.ts";
import { ScreenShareStore } from "../ScreenShareStore.ts";
import { BrokerFrameDecoder } from "./brokerFrames.ts";
import {
  encodeToRules,
  parseToBroker,
  type BrokerAnswer,
  type BrokerAsk,
  type BrokerCapture,
  type BrokerDisplay,
  type BrokerSessionKind,
  type DesktopRole,
  type ToBrokerMessage,
  type ToRulesMessage,
} from "./brokerMessages.ts";
import { ScreenHostService } from "./screenHostService.ts";
import { attemptsFile, storeFiles } from "./stateFiles.ts";

export const PASSWORD = "test-only-2018";
const DISPLAY: BrokerDisplay = {
  id: "card1-DP-1",
  label: "Studio Display",
  primary: true,
  x: 0,
  y: 0,
  width: 1920,
  height: 1080,
  scale: 1,
};

/** The native broker: it keeps its own reading of the session and refuses by it, as the real one. */
export class FakeBroker {
  readonly got: Array<ToBrokerMessage> = [];
  /** Helper lines, parsed; an unlock line only as its type. */
  readonly lines: Array<Record<string, unknown>> = [];
  readonly asked: Array<BrokerAsk> = [];
  readonly captures: Array<BrokerCapture> = [];
  /** How a person answers the system's dialog; null leaves it open. */
  person: BrokerAnswer | null = "approved";
  /** Whether the windows program draws the banner it is given. */
  draws = true;
  session: BrokerSessionKind = "user";
  locked: boolean | null = false;
  armed = false;
  /** Lines that reached the input device: `down:KeyA`, `up:KeyA`, `move`. */
  readonly posted: Array<string> = [];
  activity = 0;
  private generation = 1;
  private nextConn = 0;
  private config: Record<string, unknown> = {};
  private gate: string | null | undefined = undefined;
  private open = false;
  private digest = 0;
  readonly programs = new Map<number, { role: DesktopRole; got: Array<Record<string, unknown>> }>();
  private readonly stream: NodeStream.Duplex;

  constructor(stream: NodeStream.Duplex) {
    this.stream = stream;
    const decoder = new BrokerFrameDecoder("toBroker");
    stream.on("data", (chunk: Buffer) =>
      decoder.push(chunk, (frame) => {
        const message = parseToBroker(frame);
        if (message === null) throw new Error("the rules sent what the broker does not read");
        // Nor does the real one read half a surrogate pair, which only JSON.parse lets through.
        if (/\\ud[89a-f]/i.test(JSON.stringify(message)))
          throw new Error("the rules sent text that is not well-formed");
        this.activity += 1;
        // A pair of streams in one process answers inside the write; two processes never do.
        queueMicrotask(() => this.heard(message));
      }),
    );
  }

  tell(message: ToRulesMessage): void {
    this.activity += 1;
    if (!this.stream.destroyed) this.stream.write(encodeToRules(message));
  }

  hello(): void {
    this.tell({ t: "hello", v: 1, uid: 1000, user: "alex", hostname: "studio" });
    this.tell({ t: "displays", displays: [DISPLAY], reason: null });
    this.tellSession();
  }

  /** The second display, beside the first or showing the same. */
  addDisplay(mirrored = false): void {
    const x = mirrored ? DISPLAY.x : DISPLAY.width;
    const second = { ...DISPLAY, id: "card1-DP-2", primary: false, x };
    this.tell({ t: "displays", displays: [DISPLAY, second], reason: null });
  }

  /** Another display in place of the first. */
  swapDisplay(): void {
    this.tell({ t: "displays", displays: [{ ...DISPLAY, id: "card1-DP-2" }], reason: null });
  }

  crash(): void {
    this.stream.destroy();
  }

  /** The screen in front changed. */
  show(session: BrokerSessionKind, locked: boolean | null = false): void {
    // A sign-in while a control run is open is undone like an unlock.
    if (this.session === "greeter" && session === "user" && this.open) this.armed = true;
    this.session = session;
    this.locked = locked;
    this.digest += 1;
    this.tellSession();
    this.tellGate();
  }

  private tellSession(): void {
    const { session, locked, armed } = this;
    this.tell({ t: "session", generation: (this.generation += 1), session, locked, armed });
  }

  private tellGate(): void {
    if (!this.open) return;
    const gate =
      this.session === "user" && this.locked === false
        ? null
        : this.session === "user" && this.locked === true
          ? "lock_screen"
          : this.session === "greeter" && this.config.login === true
            ? null
            : "locked";
    if (gate === this.gate) return;
    this.gate = gate;
    this.reply({ t: "gate", blocked: gate });
  }

  private reply(line: Record<string, unknown>): void {
    this.tell({ t: "control", line: Buffer.from(JSON.stringify(line)) });
  }

  private lock(): void {
    this.armed = false;
    if (this.session === "user" && this.locked === false) this.show("user", true);
  }

  connect(role: DesktopRole): number {
    const conn = (this.nextConn += 1);
    this.programs.set(conn, { role, got: [] });
    this.tell({ t: "desktop_opened", conn, role });
    return conn;
  }

  /** A line from a desktop program, whatever it holds. */
  say(conn: number, data: Record<string, unknown>): void {
    this.tell({ t: "desktop_message", conn, data });
  }

  disconnect(conn: number): void {
    this.programs.delete(conn);
    this.tell({ t: "desktop_closed", conn });
  }

  /** What was sent to a program, by its type, oldest first. */
  told(conn: number, t: string): Array<Record<string, unknown>> {
    return (this.programs.get(conn)?.got ?? []).filter((message) => message.t === t);
  }

  private heard(message: ToBrokerMessage): void {
    this.got.push(message);
    switch (message.t) {
      case "control_open":
        this.open = true;
        this.gate = undefined;
        this.config = {};
        return this.reply({
          t: "ready",
          trusted: true,
          gate: 3,
          actions: false,
          text: false,
          ack: true,
        });
      case "control":
        return this.line(Buffer.from(message.line).toString("utf8"));
      case "control_close":
        if (this.armed) this.lock();
        this.open = false;
        return this.tell({ t: "control_ended", code: 0 });
      case "capture":
        this.captures.push(message);
        return this.picture(message);
      case "ask":
        this.asked.push(message);
        if (this.person !== null)
          this.tell({ t: "ask_answer", id: message.id, result: this.person });
        return;
      case "desktop_message": {
        const program = this.programs.get(message.conn);
        program?.got.push({ ...message.data });
        if (program?.role === "windows" && message.data.t === "banner" && this.draws)
          this.say(message.conn, { t: "banner_ready", id: message.data.id });
        return;
      }
      case "desktop_closed":
        this.programs.delete(message.conn);
        return;
      default:
        return;
    }
  }

  private line(text: string): void {
    if (text.startsWith('{"t":"unlock"')) {
      this.lines.push({ t: "unlock" });
      const record = Buffer.from((JSON.parse(text) as { h: string }).h, "hex");
      const typed = record.subarray(1, 1 + record[0]!).toString("utf8");
      if (this.session !== "user" || this.locked !== true || this.config.lockScreen !== true)
        return this.reply({ t: "unlock", ok: false, reason: "not_lock_screen" });
      if (typed !== PASSWORD)
        return this.reply({ t: "unlock", ok: false, reason: "wrong_password" });
      this.armed = true;
      this.show("user", false);
      return this.reply({ t: "unlock", ok: true });
    }
    const line = JSON.parse(text) as Record<string, unknown>;
    this.lines.push(line);
    switch (line.t) {
      case "config":
        this.config = line;
        this.gate = undefined;
        this.tellGate();
        break;
      case "input":
        for (const event of line.events as Array<{ t: string; code?: string; down?: boolean }>)
          if (this.gate === null || event.down === false)
            this.posted.push(
              event.t === "key" ? `${event.down ? "down" : "up"}:${event.code}` : event.t,
            );
        break;
      case "release":
        this.reply({ t: "released" });
        break;
      case "relock":
        this.lock();
        this.reply({ t: "relocked", ok: true });
        break;
      case "leave_unlocked":
        this.armed = false;
        this.reply({ t: "left_unlocked" });
        break;
      case "lock_state":
        this.reply({
          t: "lock_state",
          screenLocked: this.locked,
          lockScreen: this.session === "user" && this.locked === true,
        });
        break;
    }
    if (typeof line.a === "number") this.reply({ t: "handled", a: line.a });
  }

  private picture({ id, want, maxEdge, quality, previousDigest }: BrokerCapture): void {
    const front =
      this.session === "greeter"
        ? "login"
        : this.session === "user" && this.locked !== null
          ? this.locked
            ? "lock"
            : "desktop"
          : null;
    const digest = `${front}:${this.digest}:${maxEdge}:${quality}`;
    const kind = front !== want ? "refused" : digest === previousDigest ? "same" : "frame";
    this.tell({
      t: "picture",
      header: {
        id,
        kind,
        generation: this.generation,
        ...(kind === "frame"
          ? { width: 1280, height: 720, digest, nonBlack: true, grabMs: 4, encodeMs: 6, quality }
          : {
              width: 0,
              height: 0,
              digest: "",
              nonBlack: false,
              grabMs: 0,
              encodeMs: 0,
              quality: 0,
            }),
      },
      jpeg: kind === "frame" ? Buffer.from(`picture of the ${front}`) : new Uint8Array(0),
    });
  }
}

export const makeStateDir = (): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "screen-host-"));
  const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  NodeFS.writeFileSync(
    NodePath.join(dir, "host-key.pem"),
    privateKey.export({ format: "pem", type: "pkcs8" }),
    { mode: 0o600 },
  );
  return dir;
};

export async function screenHost(options?: {
  /** The folder of an earlier run: the service starts again with what it kept. */
  readonly dir?: string;
  readonly now?: number;
  /** Permissions a person gave earlier, for a device this machine knows. */
  readonly grants?: {
    readonly device: Device;
    readonly control?: true;
    readonly unlock?: true;
    readonly login?: true;
  };
  readonly attempts?: "unwritable";
}) {
  let now = options?.now ?? START;
  const dir = options?.dir ?? makeStateDir();
  const files = storeFiles(dir, () => now);
  const given = options?.grants;
  if (given !== undefined) {
    const store = new ScreenShareStore(files);
    const { device } = given.device;
    store.setEnabled(true);
    store.rememberDevice(device.thumbprint);
    store.addGrant(device);
    if (given.control) store.addControlGrant(device);
    if (given.unlock) store.addUnlockGrant(device.thumbprint);
    if (given.login) store.addLoginGrant(device.thumbprint);
  }
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  const [ours, theirs] = NodeStream.duplexPair();
  // A socket copies what is written; this pair hands over the same memory, which the service wipes.
  const write = ours._write.bind(ours);
  ours._write = (chunk: Buffer, encoding, done) => write(Buffer.from(chunk), encoding, done);
  // Nor does it pass on that its other end is gone, as a socket does.
  theirs.on("close", () => ours.destroy());
  const broker = new FakeBroker(theirs);
  const logs: Array<string> = [];
  const exits: Array<number> = [];
  /** What the server got for the viewer, and why it was told a session is over. */
  const sent: Array<Uint8Array> = [];
  const closes: Array<{ sid: string; reason: string }> = [];
  const statuses: Array<Record<string, unknown>> = [];
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
  let socket: HostSocket | null = null;
  let nonce = "";
  let activity = 0;
  const open = (): HostSocket => {
    const made: HostSocket = {
      send: (data) => {
        activity += 1;
        if (typeof data !== "string") {
          const frame = decodeScreenShareHostFrame(data);
          if (frame !== null) sent.push(new Uint8Array(frame.payload));
          return;
        }
        const message = JSON.parse(data) as Record<string, any>;
        if (message.t === "system_hello") {
          nonce = newSystemHostNonce();
          queueMicrotask(() => made.onMessage?.(JSON.stringify({ t: "challenge", nonce })));
        } else if (message.t === "system_proof") {
          if (verifySystemHostProof({ publicKey, nonce, environmentId: ENV, sig: message.sig }))
            queueMicrotask(() => made.onMessage?.('{"t":"attached"}'));
        } else if (message.t === "status") statuses.push(message.status);
        else if (message.t === "close") closes.push({ sid: message.sid, reason: message.reason });
      },
      close: () => {},
      onOpen: null,
      onMessage: null,
      onClose: null,
    };
    socket = made;
    queueMicrotask(() => made.onOpen?.());
    return made;
  };
  const service = new ScreenHostService(ours, {
    now: () => now,
    after: (ms, run) => {
      const timer = { at: now + ms, run, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    store: files,
    attempts:
      options?.attempts === "unwritable"
        ? { ...attemptsFile(dir), save: () => false }
        : attemptsFile(dir),
    server: () => ({
      target: () =>
        Promise.resolve({
          url: "ws://127.0.0.1:8319/host",
          sign: (challenge) =>
            signSystemHostProof({ privateKey, nonce: challenge, environmentId: ENV }),
        }),
      attached: () => {},
    }),
    open,
    log: (line) => void logs.push(line),
    exit: (code) => exits.push(code),
  });
  const running = () =>
    (
      service as unknown as {
        running: { sessions: ScreenShareSessions; store: ScreenShareStore } | null;
      }
    ).running;
  /** Until nothing moves any more on either wire or in the session. Waits on no clock. */
  const settle = async () => {
    for (let quiet = 0; quiet < 8;) {
      const before = activity + broker.activity;
      await running()?.sessions.idle();
      await new Promise<void>((resolve) => setImmediate(resolve));
      quiet = before === activity + broker.activity ? quiet + 1 : 0;
    }
  };
  /** Moves the clock, running each timer that comes due, in order. */
  const advance = async (ms: number) => {
    await settle();
    const target = now + ms;
    for (;;) {
      const [due] = timers
        .filter((timer) => timer.live && timer.at <= target)
        .toSorted((a, b) => a.at - b.at);
      if (due === undefined) break;
      due.live = false;
      now = Math.max(now, due.at);
      due.run();
      await settle();
    }
    now = target;
    await settle();
  };
  broker.hello();
  await settle();
  const store = running()!.store;
  /** The shape the shared viewer drives; it reaches the service only through the server's socket. */
  const viewerSide = {
    sessions: {
      opened: (sid: string, environmentId: string, device: Device["device"]) =>
        socket?.onMessage?.(JSON.stringify({ t: "open", sid, environmentId, device })),
      received: (sid: string, payload: Uint8Array) =>
        socket?.onMessage?.(encodeScreenShareHostFrame(sid, payload)),
      idle: settle,
    },
    sent,
    store,
    now: () => now,
  } as unknown as Rig;
  return {
    service,
    broker,
    store,
    dir,
    logs,
    exits,
    closes,
    statuses,
    settle,
    advance,
    now: () => now,
    /** The enrolled user's desktop: the session agent and the windows program. */
    desktop: async () => {
      const agent = broker.connect("agent");
      const windows = broker.connect("windows");
      await settle();
      return { agent, windows };
    },
    view: (device: Device, knowsMachine = true, sid: string = SID) =>
      connect(viewerSide, device, { knowsMachine, sid }),
  };
}

export type ScreenHost = Awaited<ReturnType<typeof screenHost>>;
