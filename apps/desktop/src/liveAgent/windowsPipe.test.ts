// @effect-diagnostics nodeBuiltinImport:off -- The test spawns a real helper and reads its slot 3 stream.
/**
 * Persi Jarvis on Windows, the pipe (increment 1954, T-01): Node spawns the Rust helper
 * `persi-live-control.exe` the way Electron main spawns the macOS helper, stdin as the liveness
 * pipe and slot 3 as the JSON line pipe, and both directions work at once.
 *
 * `PERSI_JARVIS_PIPE_HELPER` names the built helper. On Windows the helper is required and the
 * run fails without it. Elsewhere it runs only when the variable is set (the helper reads fd 3
 * there), so the desktop suite on macOS and Linux skips it.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeReadline from "node:readline";
import type * as NodeStream from "node:stream";

import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { LIVE_AGENT_WINDOWS_MIN_BUILD, windowsBuildOf } from "./LiveAgentServer.ts";

const helper = process.env.PERSI_JARVIS_PIPE_HELPER;
const windows = HostProcessPlatform.defaultValue() === "win32";
const children: NodeChildProcess.ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill();
});

/**
 * A time budget: a number of milliseconds for one wait, or a signal from `AbortSignal.timeout`
 * that several waits share, so a loop of reads ends when its one deadline passes.
 */
type Deadline = number | AbortSignal;

/** The signal for a budget: `ms` from now, or the signal several waits already share. */
const signalOf = (deadline: Deadline): AbortSignal =>
  typeof deadline === "number" ? AbortSignal.timeout(deadline) : deadline;

/** Resolves with the promise, or fails once the deadline passes without it. */
async function within<T>(promise: Promise<T>, deadline: Deadline, what: string): Promise<T> {
  const signal = signalOf(deadline);
  const budget = typeof deadline === "number" ? ` within ${deadline} ms` : " before the deadline";
  const late = new Promise<never>((_, reject) => {
    const fail = () => reject(new Error(`no ${what}${budget}`));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
  return Promise.race([promise, late]);
}

function spawnHelper(
  slot3: "pipe" | "overlapped" | "ignore",
  args: readonly string[],
  env: Record<string, string> = { PERSI_AGENT_PIPE: "3" },
) {
  const child = NodeChildProcess.spawn(helper!, ["--agent", ...args], {
    stdio: ["pipe", "ignore", "pipe", slot3],
    env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...env },
    windowsHide: true,
  });
  children.push(child);
  const exited = new Promise<[number | null, string | null]>((resolve) =>
    child.once("exit", (code, signal) => resolve([code, signal])),
  );
  return { child, exited };
}

function pipeOf(child: NodeChildProcess.ChildProcess) {
  const stream = child.stdio[3] as NodeStream.Duplex;
  const lines = NodeReadline.createInterface({ input: stream, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]();
  return {
    send: (value: unknown) => stream.write(`${JSON.stringify(value)}\n`),
    next: async (deadline: Deadline): Promise<Record<string, unknown>> => {
      const line = await within(lines.next(), deadline, "line from the helper");
      if (line.done) throw new Error("the helper closed the pipe");
      return JSON.parse(line.value) as Record<string, unknown>;
    },
  };
}

const HELLO = { id: 1, op: "hello", version: 7, mode: "act" };

/**
 * What the Windows helper serves end to end without the local speech model (the test helper has
 * none), in the protocol's order: `speech` and `localSpeech` come only when something can hear.
 * Not served: `focusFrame`, `waitTarget`, `recordable`, `labels`, `chords`, `talkShortcut` and
 * the gesture `windowFrame`.
 */
const WINDOWS_CAPABILITIES = [
  "capture",
  "elements",
  "ink",
  "input",
  "voice",
  "takeover",
  "companion",
  "handoff",
  "apps",
  "folders",
  "openContext",
  "facts",
  "micWatch",
  "quiet",
  "listen",
  "textWindow",
  "cloudSpeech",
  "files",
  "showInput",
  "windowTargets",
  "drag",
  "draw",
  "inkText",
  "inkPath",
  "inkStay",
  "place",
  "hitTest",
];

type Pipe = ReturnType<typeof pipeOf>;

/**
 * The next record that is not an event, skipping events such as `speechFallback`, all within one
 * budget.
 */
async function nextReply(pipe: Pipe, deadline: Deadline): Promise<Record<string, unknown>> {
  const signal = signalOf(deadline);
  for (;;) {
    const record = await pipe.next(signal);
    if (record.event === undefined) return record;
  }
}

/**
 * The next `name` event, skipping other events, all within one budget of `ms`; a reply in
 * between fails the test.
 */
async function nextEvent(pipe: Pipe, name: string, ms: number): Promise<Record<string, unknown>> {
  const signal = signalOf(ms);
  for (;;) {
    const record = await pipe.next(signal);
    expect(record.event, JSON.stringify(record)).toBeDefined();
    if (record.event === name) return record;
  }
}

/** What `--pipe-probe` says the helper found in slot 3. */
async function transportOf(child: NodeChildProcess.ChildProcess): Promise<string> {
  const lines = NodeReadline.createInterface({ input: child.stderr!, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]();
  const line = await within(lines.next(), 5000, "transport line on stderr");
  return line.done ? "" : line.value;
}

/** On Windows plain `"pipe"` arrives synchronous and `"overlapped"` overlapped; elsewhere fd 3. */
const EXPECTED_TRANSPORT = {
  pipe: windows ? "slot3: synchronous" : "slot3: fd3",
  overlapped: windows ? "slot3: overlapped" : "slot3: fd3",
} as const;

describe.skipIf(!windows && helper === undefined)("Persi Jarvis helper pipe", () => {
  it("has the built helper", () => {
    expect(helper, "PERSI_JARVIS_PIPE_HELPER names persi-live-control.exe").toBeTruthy();
  });

  describe.each(["pipe", "overlapped"] as const)("slot 3 as %s", (slot3) => {
    it("answers hello, writes while it waits to read, and stops when stdin ends", async () => {
      const { child, exited } = spawnHelper(slot3, ["--pipe-probe"]);
      const pipe = pipeOf(child);
      expect(await transportOf(child)).toBe(EXPECTED_TRANSPORT[slot3]);

      pipe.send(HELLO);
      const hello = await pipe.next(5000);
      expect(hello).toMatchObject({ id: 1, op: "hello", version: 7, platform: "windows" });
      // The Windows build serves a session; elsewhere the helper builds none of it.
      expect(hello.capabilities).toEqual(windows ? WINDOWS_CAPABILITIES : []);

      // Nothing is asked now, so the helper's reader is waiting in a read while it writes. A
      // `speechFallback` for the missing local model may come first.
      expect(await nextEvent(pipe, "permissions", 3000)).toMatchObject({ event: "permissions" });

      // Before start, a served op is not started yet; an unserved one is unsupported.
      pipe.send({ id: 2, op: "observe", elements: false });
      expect(await nextReply(pipe, 3000)).toEqual({
        id: 2,
        op: "observe",
        error: windows ? "not_started" : "unsupported",
      });

      child.stdin!.end();
      expect(await nextEvent(pipe, "stop", 2000)).toEqual({
        event: "stop",
        reason: "pipe_closed",
        released: true,
      });
      expect(await within(exited, 2000, "exit after stdin ended")).toEqual([0, null]);
    });
  });

  // The waits add up to 14 s at most, inside the 15 s test timeout of the desktop suite
  // (`apps/desktop`); the Windows CI step runs this file from the root, under its 60 s.
  it.skipIf(!windows)(
    "releases and exits within 2 s when stdin ends in a started session",
    async () => {
      const { child, exited } = spawnHelper("overlapped", []);
      const pipe = pipeOf(child);
      // One 12 s budget from spawn to a started session. A newly spawned helper pays its cold
      // start (a virus scan of the new exe, the first DLL loads) once, before hello, so hello may
      // take more than the 5 s the other cases allow, and start takes what is left.
      const starting = AbortSignal.timeout(12_000);
      pipe.send(HELLO);
      expect(await nextReply(pipe, starting)).toMatchObject({ id: 1, op: "hello" });
      pipe.send({
        id: 2,
        op: "start",
        mode: "act",
        speak: false,
        recipients: ["Persi"],
        share: { kind: "screen" },
      });
      // Events (a permission change) may come first; the start's own reply must say started.
      let started = await pipe.next(starting);
      while (started.id !== 2) started = await pipe.next(starting);
      expect(started).toEqual({ id: 2, op: "start", started: true });

      // One 2 s deadline from the moment stdin ends: the stop event and the exit both before it.
      const release = AbortSignal.timeout(2000);
      child.stdin!.end();
      let stop = await pipe.next(release);
      while (stop.event !== "stop") stop = await pipe.next(release);
      expect(stop).toEqual({ event: "stop", reason: "pipe_closed", released: true });
      expect(await within(exited, release, "exit after stdin ended")).toEqual([0, null]);
    },
  );

  it.skipIf(!windows)("stops when the process named by --parent-pid exits", async () => {
    const parent = NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    children.push(parent);
    const { child, exited } = spawnHelper("overlapped", ["--parent-pid", String(parent.pid)]);
    const pipe = pipeOf(child);
    pipe.send(HELLO);
    expect(await nextReply(pipe, 5000)).toMatchObject({ id: 1, op: "hello" });

    parent.kill();
    expect(await nextEvent(pipe, "stop", 2000)).toEqual({
      event: "stop",
      reason: "quit",
      released: true,
    });
    expect(await within(exited, 2000, "exit after the parent ended")).toEqual([0, null]);
  });

  // Parity row 1: an older Windows is refused before the pipe opens, with the exit status the Mac
  // helper gives an older macOS (3). `--os-build` can only lower the build the helper reads.
  it.skipIf(!windows)("refuses a Windows build before 19041 and serves build 19041", async () => {
    const old = spawnHelper("overlapped", ["--os-build", "19040"]);
    expect(await within(old.exited, 5000, "exit on build 19040")).toEqual([3, null]);
    const { child, exited } = spawnHelper("overlapped", ["--os-build", "19041"]);
    const pipe = pipeOf(child);
    pipe.send(HELLO);
    expect(await nextReply(pipe, 5000)).toMatchObject({ id: 1, op: "hello", platform: "windows" });
    child.stdin!.end();
    expect(await within(exited, 2000, "exit after stdin ended")).toEqual([0, null]);
  });

  // Parity row 1, the desktop's side: the status read takes this PC's build from `os.release()`
  // and calls an older one `unsupported_os`. On the runner it must read the real build, the one
  // `ver` prints, and that build must be one the helper serves, so no current PC is refused.
  it.skipIf(!windows)("reads this PC's real build for the status, as Windows reports it", () => {
    const build = windowsBuildOf(NodeOS.release());
    const ver = /\[Version (\d+)\.(\d+)\.(\d+)/.exec(
      NodeChildProcess.execFileSync("cmd.exe", ["/d", "/c", "ver"], {
        encoding: "utf8",
        windowsHide: true,
      }),
    );
    expect(ver, "cmd /c ver printed no version").not.toBeNull();
    expect(build).toBe(Number(ver![3]));
    expect(build).toBeGreaterThanOrEqual(LIVE_AGENT_WINDOWS_MIN_BUILD);
  });

  it("refuses to run without its pipe", async () => {
    const noEnv = spawnHelper("overlapped", [], {});
    expect(await within(noEnv.exited, 5000, "exit without PERSI_AGENT_PIPE")).toEqual([2, null]);
    const noSlot = spawnHelper("ignore", []);
    expect(await within(noSlot.exited, 5000, "exit without slot 3")).toEqual([2, null]);
  });
});
