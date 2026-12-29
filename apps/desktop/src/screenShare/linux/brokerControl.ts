/**
 * Control through the broker, in the shape `startScreenControlHelper` starts a
 * Mac's helper in (2018): each start gets something that looks like a child
 * process, so its acknowledgements, unlock and re-lock rules are the same code.
 *
 * The broker has one control run at a time, but a re-lock keeps the helper of
 * an earlier session until a new one took over its duty. So starts share the
 * run: the newest is in front and its lines pass; an older one may only
 * re-lock and read the lock. The run closes when the last one stops, and the
 * broker then lets go of everything and locks if a remote unlock is still to
 * be undone.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the shape of a child process, and nothing started.
import type * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the stdin of that shape.
import * as NodeStream from "node:stream";

import type { BrokerLink } from "./brokerLink.ts";
import { asFields, readJsonFields } from "./linkFields.ts";

/** The broker answers a close within its own waits for the lock; past this it is not working. */
export const CONTROL_CLOSE_MS = 30_000;
const NEWLINE = 0x0a;
const TYPE_AT = '{"t":"'.length;

/** The answer each request gets, once and in order. */
const ANSWERS: Readonly<Record<string, string>> = {
  release: "released",
  relock: "relocked",
  leave_unlocked: "left_unlocked",
  lock_state: "lock_state",
  unlock: "unlock",
};
const ANSWER_KINDS: ReadonlySet<string> = new Set(Object.values(ANSWERS));

/** `t` of a helper line, from its first bytes: a password line is never made into a string. */
const typeOf = (line: Uint8Array): string => {
  const end = line.indexOf(0x22, TYPE_AT);
  return end < 0 || end > 32 ? "" : Buffer.from(line.subarray(TYPE_AT, end)).toString("latin1");
};

class ControlRun extends NodeEvents.EventEmitter {
  readonly stdin: NodeStream.Writable;
  readonly stdout = Object.assign(new NodeEvents.EventEmitter(), { setEncoding: () => {} });
  readonly stderr = { resume: () => {} };
  /** Told to stop, or gone: nothing of it passes any more. */
  stopped = false;
  ready = false;
  config: Record<string, unknown> | null = null;
  private readonly stop: () => void;

  constructor(
    line: (run: ControlRun, bytes: Uint8Array, done: () => void) => void,
    stop: (run: ControlRun) => void,
  ) {
    super();
    this.stop = () => stop(this);
    this.stdin = new NodeStream.Writable({
      write: (chunk: Buffer, _encoding, done) => line(this, chunk, () => done()),
    });
  }

  /** A stop needs no force: the broker releases on a close, and its answer is always waited for. */
  kill(): boolean {
    this.stop();
    return true;
  }

  say(message: unknown): void {
    this.stdout.emit("data", `${JSON.stringify(message)}\n`);
  }

  exit(code: number): void {
    this.stopped = true;
    this.emit("exit", code, null);
  }
}

export class BrokerControl {
  private readonly link: Pick<BrokerLink, "send" | "fail" | "lost">;
  private readonly deps: {
    readonly after: (ms: number, run: () => void) => () => void;
    /** The broker still has a remote unlock or sign-in to undo. */
    readonly armed: () => boolean;
    /** Whether input may pass at the login screen now. */
    readonly login: () => boolean;
  };
  /** Oldest first; the last one is in front. */
  private runs: Array<ControlRun> = [];
  private state: "closed" | "open" | "closing" = "closed";
  private readyLine: Record<string, unknown> | null = null;
  private gateLine: Record<string, unknown> | null = null;
  private cancelClose: (() => void) | null = null;
  /** Who asked for each answer the broker still owes, oldest first; null for nobody. */
  private readonly owed = new Map<string, Array<ControlRun | null>>();

  constructor(link: BrokerControl["link"], deps: BrokerControl["deps"]) {
    this.link = link;
    this.deps = deps;
  }

  /** The `spawn` of `startScreenControlHelper`. */
  readonly spawn = (): NodeChildProcess.ChildProcessWithoutNullStreams => {
    if (this.link.lost) throw new Error("the broker is gone");
    const run = new ControlRun(
      (from, bytes, done) => this.line(from, bytes, done),
      (from) => this.stop(from),
    );
    this.runs.push(run);
    if (this.state === "closed") this.open();
    // The starter listens only after this returned.
    else queueMicrotask(() => this.greet(run));
    return run as unknown as NodeChildProcess.ChildProcessWithoutNullStreams;
  };

  private open(): void {
    this.state = "open";
    this.readyLine = null;
    this.gateLine = null;
    this.owed.clear();
    this.link.send({ t: "control_open" });
  }

  private greet(run: ControlRun): void {
    if (this.state !== "open" || this.readyLine === null || run.ready || run.stopped) return;
    run.ready = true;
    run.say(this.readyLine);
    if (this.gateLine !== null && !run.stopped) run.say(this.gateLine);
  }

  private get front(): ControlRun | undefined {
    return this.runs.at(-1);
  }

  /** One line a run wrote. */
  private line(run: ControlRun, bytes: Uint8Array, done: () => void): void {
    if (run.stopped || this.state !== "open") return done();
    const line = bytes.at(-1) === NEWLINE ? bytes.subarray(0, -1) : bytes;
    const type = typeOf(line);
    // The unlock line is passed as it is, and its writer wipes it only once it has left.
    if (type === "unlock") {
      if (run !== this.front) return done();
      this.owe("unlock", run);
      return this.link.send({ t: "control", line }, done);
    }
    const shared = this.runs.length > 1;
    if (type === "config") {
      run.config = readJsonFields(line);
      if (run === this.front) this.configure(run);
    } else if (type === "leave_unlocked" && shared) {
      // The duty to lock again stays with the run; only the last one can give it up.
      queueMicrotask(() => run.say({ t: "left_unlocked" }));
    } else if (run === this.front || type === "relock" || type === "lock_state") {
      const answer = ANSWERS[type];
      if (answer !== undefined) this.owe(answer, run);
      this.link.send({ t: "control", line });
    } else if (type === "release") {
      // What it held was let go when the newer one came to the front.
      queueMicrotask(() => run.say({ t: "released" }));
    }
    done();
  }

  private owe(answer: string, run: ControlRun | null): void {
    const waiting = this.owed.get(answer);
    // The broker does not answer a leave it may not grant, so an earlier one is not waited for.
    if (waiting === undefined || answer === "left_unlocked") this.owed.set(answer, [run]);
    else waiting.push(run);
  }

  /** A config never says less than is armed, and carries the login permission as it is now. */
  private configure(run: ControlRun): void {
    if (run.config === null) return;
    const config = {
      ...run.config,
      relockOnExit: run.config.relockOnExit === true || this.deps.armed(),
      login: this.deps.login(),
    };
    this.link.send({ t: "control", line: Buffer.from(JSON.stringify(config), "utf8") });
  }

  private stop(run: ControlRun): void {
    if (run.stopped) return;
    if (this.runs.length > 1) {
      const wasFront = run === this.front;
      this.runs = this.runs.filter((other) => other !== run);
      if (wasFront && this.state === "open") {
        this.owe("released", null);
        this.link.send({ t: "control", line: Buffer.from('{"t":"release"}') });
        if (this.front !== undefined) this.configure(this.front);
      }
      run.stopped = true;
      return queueMicrotask(() => run.exit(0));
    }
    run.stopped = true;
    if (this.state !== "open") return;
    this.state = "closing";
    this.link.send({ t: "control_close" });
    this.cancelClose = this.deps.after(CONTROL_CLOSE_MS, () =>
      this.link.fail("control did not end"),
    );
  }

  /** `control` from the broker. */
  heard(bytes: Uint8Array): void {
    const message = readJsonFields(bytes);
    if (message === null || typeof message.t !== "string") return;
    if (message.t === "ready") {
      this.readyLine = message;
      for (const run of this.runs) this.greet(run);
      return;
    }
    if (ANSWER_KINDS.has(message.t)) {
      const owner = this.owed.get(message.t)?.shift();
      if (owner !== undefined && owner !== null && !owner.stopped) owner.say(message);
      return;
    }
    if (message.t === "gate") this.gateLine = asFields(message);
    const { front } = this;
    if (front?.ready === true && !front.stopped) front.say(message);
  }

  /** `control_ended` from the broker: whoever is here is gone, unless it came after the close. */
  ended(code: number): void {
    this.cancelClose?.();
    this.cancelClose = null;
    const closing = this.state === "closing";
    this.state = "closed";
    const gone = closing ? this.runs.filter((run) => run.stopped) : this.runs;
    this.runs = this.runs.filter((run) => !gone.includes(run));
    if (this.runs.length > 0) this.open();
    for (const run of gone) run.exit(code);
  }

  /** The broker is gone. It let go of everything as it went. */
  lost(): void {
    this.cancelClose?.();
    this.state = "closed";
    const { runs } = this;
    this.runs = [];
    for (const run of runs) run.exit(0);
  }
}
