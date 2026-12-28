// @effect-diagnostics nodeBuiltinImport:off -- Fake JSONL helper scripts in a temp dir for process lifecycle races.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { liveControlGate } from "../window/liveControlGate.ts";
import { createLiveControlGateLock, jarvis2LeaseRefusal } from "./Jarvis2DesktopService.ts";
import { Jarvis2NativeProcess, compileDevHelperOnce } from "./Jarvis2NativeProcess.ts";
import { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jarvis2-races-"));
  tempDirs.push(dir);
  return dir;
}

/** `hang` never answers, `crash` exits without answering, anything else answers ok. */
function fakeHelper(): string {
  const binPath = NodePath.join(tempDir(), "fake-helper");
  NodeFS.writeFileSync(
    binPath,
    `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.op === "ping" && req.id.startsWith("hang")) return;
  if (req.op === "click" && req.x === 13) process.exit(3);
  if (req.op === "ping" && req.id.startsWith("crash")) process.exit(4);
  if (req.op === "speak" || req.op === "shutdown") emit({ event: "speech_done", interrupted: false });
  emit({ event: "response", id: req.id, ok: true, detail: "ok:" + req.op });
  if (req.op === "shutdown") process.exit(0);
});
`,
    { mode: 0o755 },
  );
  return binPath;
}

const childPrototype = NodeChildProcess.ChildProcess.prototype;
const originalChildEmit = childPrototype.emit;
afterEach(() => {
  childPrototype.emit = originalChildEmit;
});

/** Resolves when the next child process emits "close", the last event a child ever sends. */
function nextChildClose(): Promise<void> {
  return new Promise<void>((resolve) => {
    childPrototype.emit = function (
      this: NodeChildProcess.ChildProcess,
      event: string | symbol,
      ...args: unknown[]
    ): boolean {
      const handled = Reflect.apply(originalChildEmit, this, [event, ...args]) as boolean;
      if (event === "close") {
        childPrototype.emit = originalChildEmit;
        resolve();
      }
      return handled;
    };
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("Jarvis 2 native helper process races", () => {
  it("tells exit listeners when the helper cannot spawn at all, once", async () => {
    const proc = new Jarvis2NativeProcess(NodePath.join(tempDir(), "missing-helper"));
    const exits: Array<number | null> = [];
    proc.onExit((code) => exits.push(code));
    const closed = nextChildClose();
    proc.start();
    await closed;
    expect(exits).toHaveLength(1);
    expect(proc.running).toBe(false);
  });

  it("refuses a request id that is still waiting, and the first caller keeps its answer", async () => {
    const proc = new Jarvis2NativeProcess(fakeHelper());
    proc.start();
    try {
      const first = proc
        .send({ id: "hang-1", op: "ping" }, { timeoutMs: 2_000 })
        .then(
          () => "answered",
          () => "rejected",
        );
      expect(await proc.send({ id: "hang-1", op: "ping" })).toEqual({
        event: "response",
        id: "hang-1",
        ok: false,
        detail: "native_helper_duplicate_request_id",
      });
      expect(await proc.send({ id: "other", op: "ping" })).toMatchObject({ ok: true });
      await proc.stop();
      expect(await first).toBe("rejected");
    } finally {
      await proc.stop();
    }
  });

  it("reports input that may be held only when the helper died during an input request", async () => {
    const clicking = new Jarvis2NativeProcess(fakeHelper());
    const clickExit = new Promise<void>((resolve) => clicking.onExit(() => resolve()));
    clicking.start();
    await expect(clicking.send({ id: "c1", op: "click", x: 13, y: 1 })).rejects.toThrow(
      /jarvis2_helper_exited/,
    );
    await clickExit;
    expect(clicking.mayHaveLeftInputHeld).toBe(true);

    const pinging = new Jarvis2NativeProcess(fakeHelper());
    const pingExit = new Promise<void>((resolve) => pinging.onExit(() => resolve()));
    pinging.start();
    expect(await pinging.send({ id: "c2", op: "click", x: 1, y: 1 })).toMatchObject({ ok: true });
    await expect(pinging.send({ id: "crash-1", op: "ping" })).rejects.toThrow();
    await pingExit;
    expect(pinging.mayHaveLeftInputHeld).toBe(false);
  });

  it("hears events while running and none from a stopped helper still draining stdout", async () => {
    const proc = new Jarvis2NativeProcess(fakeHelper());
    const events: string[] = [];
    proc.onEvent((event) => events.push(event.event));
    proc.start();
    expect(await proc.send({ id: "s1", op: "speak", text: "hi", voiceName: null })).toMatchObject({ ok: true });
    expect(events).toEqual(["speech_done"]);
    // The fake helper emits one more speech_done just before it answers the shutdown request, so
    // readline has delivered it by the time stop() returns.
    await proc.stop();
    expect(events).toEqual(["speech_done"]);
  });

  it("shares one shutdown between concurrent stops", async () => {
    const proc = new Jarvis2NativeProcess(fakeHelper());
    proc.start();
    expect(await proc.send({ id: "p", op: "ping" })).toMatchObject({ ok: true });
    const a = proc.stop();
    const b = proc.stop();
    expect(b).toBe(a);
    await Promise.all([a, b]);
    expect(proc.running).toBe(false);
  });
});

describe("Jarvis 2 dev helper build", () => {
  it("builds once for concurrent starts and publishes the binary only by rename", async () => {
    const devBin = NodePath.join(tempDir(), "out", "persi-jarvis2-control");
    const outputs: string[] = [];
    const gate = deferred();
    const compile = async (outPath: string) => {
      outputs.push(outPath);
      NodeFS.writeFileSync(outPath, "#!/bin/sh\n", { mode: 0o755 });
      await gate.promise;
      // Not published while it is still being written.
      expect(NodeFS.existsSync(devBin)).toBe(false);
    };
    const a = compileDevHelperOnce(devBin, compile);
    const b = compileDevHelperOnce(devBin, compile);
    gate.resolve();
    expect(await a).toBe(devBin);
    expect(await b).toBe(devBin);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).not.toBe(devBin);
    expect(NodeFS.readdirSync(NodePath.dirname(devBin))).toEqual(["persi-jarvis2-control"]);
  });

  it("a failed build leaves neither a binary nor a temporary file", async () => {
    const devBin = NodePath.join(tempDir(), "persi-jarvis2-control");
    await expect(
      compileDevHelperOnce(devBin, async (outPath) => {
        NodeFS.writeFileSync(outPath, "partial", { mode: 0o755 });
        throw new Error("swiftc_build_failed:boom");
      }),
    ).rejects.toThrow("swiftc_build_failed");
    expect(NodeFS.readdirSync(NodePath.dirname(devBin))).toEqual([]);
  });
});

function voiceHarness() {
  const log: string[] = [];
  let startGate: Promise<void> | null = null;
  const speakGates = new Map<string, ReturnType<typeof deferred>>();
  const coordinator = new Jarvis2VoiceCoordinator({
    transport: {
      startListening: async () => {
        log.push("mic:start");
        if (startGate) await startGate;
      },
      stopListening: async () => {
        log.push("mic:stop");
      },
      speak: async (_engine, text) => {
        log.push(`tts:${text}`);
        const gate = deferred();
        speakGates.set(text, gate);
        await gate.promise;
      },
      stopSpeaking: async () => {
        log.push("tts:stop");
      },
    },
    speechEngine: "apple-speech",
    voiceOutput: "macos-avspeech",
    voiceName: null,
    halfDuplexEchoSafe: true,
  });
  return {
    coordinator,
    log,
    speakGates,
    holdStart: (gate: Promise<void> | null) => {
      startGate = gate;
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("Jarvis 2 voice coordinator races", () => {
  it("a stop while the mic is starting leaves it stopped and closed", async () => {
    const h = voiceHarness();
    const gate = deferred();
    h.holdStart(gate.promise);
    const starting = h.coordinator.startSession();
    await flush();
    await h.coordinator.stopAll();
    gate.resolve();
    await starting;
    expect(h.coordinator.state.mic).toBe("stopped");
    expect(h.log.at(-1)).toBe("mic:stop");
  });

  it("a takeover while the mic reopens after a reply keeps it stopped", async () => {
    const h = voiceHarness();
    await h.coordinator.startSession();
    const gate = deferred();
    const reply = h.coordinator.speakReply("hello");
    await flush();
    h.holdStart(gate.promise);
    h.speakGates.get("hello")!.resolve();
    await flush();
    await h.coordinator.handleTakeover("stop_button");
    gate.resolve();
    await reply;
    expect(h.coordinator.state.mic).toBe("stopped");
    expect(h.log.at(-1)).toBe("mic:stop");
  });

  it("overlapping replies reopen the mic once, after the last one ends", async () => {
    const h = voiceHarness();
    await h.coordinator.startSession();
    h.log.length = 0;
    const one = h.coordinator.speakReply("one");
    const two = h.coordinator.speakReply("two");
    await flush();
    h.speakGates.get("one")!.resolve();
    await one;
    expect(h.coordinator.state.mic).toBe("muted_for_tts");
    expect(h.log).not.toContain("mic:start");
    h.speakGates.get("two")!.resolve();
    await two;
    expect(h.coordinator.state.mic).toBe("listening");
    expect(h.log.filter((l) => l === "mic:start")).toHaveLength(1);
    expect(h.log.filter((l) => l === "mic:stop")).toHaveLength(1);
  });
});

describe("Jarvis 2 gate after a helper crash", () => {
  it("a lease released with input that may be held keeps the gate's held record", () => {
    const gateLock = createLiveControlGateLock();
    const lease = gateLock.acquireLease("jarvis2");
    expect(lease).not.toBeNull();
    lease!.release([]);
    try {
      expect(liveControlGate.jarvis2Running).toBe(false);
      expect(liveControlGate.releasePending).toEqual([]);
      // Nothing takes the gate until the person on this Mac answers the release prompt.
      expect(gateLock.acquireLease("jarvis2")).toBeNull();
      const asked: string[] = [];
      expect(
        jarvis2LeaseRefusal(async () => {
          asked.push("prompt");
          return false;
        }),
      ).toBe("input_may_be_held");
      expect(asked).toEqual(["prompt"]);
    } finally {
      const shown = liveControlGate.heldWarning();
      if (shown) liveControlGate.acknowledgeHeldWarning(shown);
    }
    expect(liveControlGate.releasePending).toBeNull();
  });

  it("a plain release leaves no held record", () => {
    const lease = createLiveControlGateLock().acquireLease("jarvis2");
    lease!.release();
    expect(liveControlGate.releasePending).toBeNull();
    expect(liveControlGate.jarvis2Running).toBe(false);
  });
});
