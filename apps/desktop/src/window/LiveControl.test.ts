import * as NodeEvents from "node:events";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Reads the Swift helper's exit budget as text.
import { readFileSync } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The helper only attaches fd 3 if it is a real Node Duplex.
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { macVoicePrograms } from "../../../../scripts/lib/mac-live-control.ts";
import { screenControlled } from "../screenShare/screenControl.logic.ts";
import { screenViewing } from "../screenShare/screenViewing.logic.ts";
import { liveControlGate } from "./liveControlGate.ts";

const spawn = vi.fn();
const execFile = vi.fn();
const rename = vi.fn();
// No staged local speech library, so a development build compiles as without it.
const readFile = vi.fn(async (_file: string) =>
  Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
);
const remove = vi.fn();
const app = new NodeEvents.EventEmitter();
const power = Object.assign(new NodeEvents.EventEmitter(), {
  getSystemIdleState: vi.fn(() => "active"),
});
vi.mock("electron", () => ({ app, powerMonitor: power }));
vi.mock("node:child_process", () => ({ spawn, execFile }));
vi.mock("node:fs/promises", () => ({
  stat: async (file: string) => ({ mtimeMs: file.endsWith(".swift") ? 2 : 1 }),
  readFile,
  mkdir: async () => {},
  mkdtemp: async () => "/mock/live-build",
  rename,
  rm: remove,
}));
vi.mock("../electron/DesktopOffscreen.ts", () => ({ isDesktopOffscreenTest: () => false }));
const { AGENT_EXIT_DRAIN_MS, openAgentOverlay, openLiveControl, viewsClosedNotice } =
  await import("./LiveControl.ts");
const launchesDuringImport = spawn.mock.calls.length;

const mac = {
  platform: "darwin",
  isPackaged: true,
  resourcesPath: "/Resources",
  rootDir: "/dev",
} as const;
const notify = vi.fn();
const helper = () =>
  Object.assign(new NodeEvents.EventEmitter(), {
    pid: 12345,
    kill: vi.fn(),
    exitCode: null,
    signalCode: null,
    stdin: Object.assign(new NodeEvents.EventEmitter(), { end: vi.fn() }),
  });

describe("Live Control in the main process", () => {
  let child: ReturnType<typeof helper>;
  beforeEach(() => {
    child = helper();
    spawn.mockReset().mockReturnValue(child);
    notify.mockClear();
    power.getSystemIdleState.mockReturnValue("active");
  });

  afterEach(() => {
    vi.useRealTimers();
    screenControlled.set(false);
    screenViewing.release(71);
    child.emit("close", 0);
    expect(liveControlGate.active).toBe(false);
    expect(power.eventNames()).toEqual([]);
    expect(app.eventNames()).toEqual([]);
  });

  it("loads without starting a fixture and only launches the packaged agent for a session", async () => {
    const channel = new PassThrough();
    Object.assign(child, { stdio: [child.stdin, null, null, channel] });
    const attach = vi.fn();
    const controller = new AbortController();
    vi.stubEnv("PERSI_AGENT_LIVE", "1");
    try {
      expect(launchesDuringImport).toBe(0);
      await openAgentOverlay(mac, {
        signal: controller.signal,
        attach,
        release: async () => {},
        refused: vi.fn(),
        closed: vi.fn(),
        notify,
      });
      expect(attach).toHaveBeenCalledWith(channel);
      expect(spawn).toHaveBeenCalledExactlyOnceWith(
        "/Resources/voice/persi-live-control",
        ["--agent"],
        {
          stdio: ["pipe", "ignore", "ignore", "pipe"],
          env: {
            HOME: process.env.HOME,
            TMPDIR: process.env.TMPDIR,
            LANG: process.env.LANG,
            PERSI_AGENT_PIPE: "3",
          },
        },
      );
    } finally {
      vi.unstubAllEnvs();
      channel.destroy();
    }
  });

  it("gives the agent helper time to stop its capture before it is killed", async () => {
    vi.useFakeTimers();
    const end = new AbortController();
    const channel = new PassThrough();
    Object.assign(child, { stdio: [child.stdin, null, null, channel] });
    try {
      await openAgentOverlay(mac, {
        signal: end.signal,
        attach: vi.fn(),
        release: async () => {},
        refused: vi.fn(),
        closed: vi.fn(),
        notify,
      });
      end.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      await vi.advanceTimersByTimeAsync(AGENT_EXIT_DRAIN_MS - 1);
      expect(child.kill).not.toHaveBeenCalledWith("SIGKILL");
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenLastCalledWith("SIGKILL");
      child.emit("close", null);
    } finally {
      channel.destroy();
    }
  });

  it("closes a view of another machine when the person starts Jarvis, then starts (2034)", async () => {
    const channel = new PassThrough();
    Object.assign(child, { stdio: [child.stdin, null, null, channel] });
    const end = new AbortController();
    const refused = vi.fn();
    const closer = vi.fn((asked: ReadonlyArray<{ readonly owner: number }>) => {
      for (const { owner } of asked) screenViewing.release(owner);
    });
    screenViewing.closeWith(closer);
    screenViewing.holdWindow(71, "another");
    try {
      await openAgentOverlay(mac, {
        signal: end.signal,
        attach: vi.fn(),
        release: async () => {},
        refused,
        closed: vi.fn(),
        notify,
        probe: false,
      });
      expect(closer).toHaveBeenCalledExactlyOnceWith(
        [{ owner: 71, tokens: [] }],
        expect.any(Function),
      );
      expect(refused).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenCalledExactlyOnceWith(viewsClosedNotice("Mac"), true);
      end.abort();
      await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
      child.emit("close", 0);
    } finally {
      screenViewing.closeWith(() => {});
      channel.destroy();
    }
  });

  it("never closes a view for a settings check, and refuses when a view does not close (2034)", async () => {
    vi.useFakeTimers();
    const closer = vi.fn();
    screenViewing.closeWith(closer);
    screenViewing.holdWindow(71, "another");
    try {
      const probe = vi.fn();
      await openAgentOverlay(mac, {
        signal: new AbortController().signal,
        attach: vi.fn(),
        release: async () => {},
        refused: probe,
        closed: vi.fn(),
        notify,
        probe: true,
      });
      expect(probe).toHaveBeenCalledExactlyOnceWith("showing_remote");
      expect(closer).not.toHaveBeenCalled();
      const person = vi.fn();
      const started = openAgentOverlay(mac, {
        signal: new AbortController().signal,
        attach: vi.fn(),
        release: async () => {},
        refused: person,
        closed: vi.fn(),
        notify,
        probe: false,
      });
      await vi.advanceTimersByTimeAsync(1_499);
      expect(person).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await started;
      expect(closer).toHaveBeenCalledOnce();
      expect(person).toHaveBeenCalledExactlyOnceWith("showing_remote");
      expect(spawn).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      // Closed too late, on a main process that was busy past the limit: still refused.
      const late = vi.fn();
      screenViewing.closeWith(() => screenViewing.release(71));
      const clock = vi.spyOn(performance, "now");
      let reads = 0;
      clock.mockImplementation(() => (reads++ === 0 ? 0 : 1_510));
      await openAgentOverlay(mac, {
        signal: new AbortController().signal,
        attach: vi.fn(),
        release: async () => {},
        refused: late,
        closed: vi.fn(),
        notify,
        probe: false,
      });
      clock.mockRestore();
      expect(screenViewing.active()).toBe(false);
      expect(late).toHaveBeenCalledExactlyOnceWith("showing_remote");
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      screenViewing.closeWith(() => {});
    }
  });

  it("leaves the view open when the gate would refuse the start anyway (2034)", async () => {
    const closer = vi.fn();
    screenViewing.closeWith(closer);
    screenViewing.holdWindow(71, "another");
    const refused = vi.fn();
    try {
      await liveControlGate.withAgent(() =>
        openAgentOverlay(mac, {
          signal: new AbortController().signal,
          attach: vi.fn(),
          release: async () => {},
          refused,
          closed: vi.fn(),
          notify,
          probe: false,
        }),
      );
      expect(closer).not.toHaveBeenCalled();
      expect(refused).toHaveBeenCalledExactlyOnceWith("showing_remote");
      expect(notify).not.toHaveBeenCalled();
    } finally {
      screenViewing.closeWith(() => {});
    }
  });

  it("kills the agent helper only after its capture drain deadline, with room to exit", () => {
    const source = readFileSync(
      new URL("../../../../native/live-control/LiveCaptureStreams.swift", import.meta.url),
      "utf8",
    );
    const budget = /static let budget: TimeInterval = ([0-9.]+)/.exec(source)?.[1];
    expect(budget).toBeDefined();
    // The drain ends at the budget; the log line and `_exit` need a moment after it.
    expect(Number(budget) * 1000 + 300).toBeLessThanOrEqual(AGENT_EXIT_DRAIN_MS);
  });

  it("escalates a hung launch, but only admits the next controller after close", async () => {
    vi.useFakeTimers();
    await openLiveControl(mac, notify);
    power.emit("lock-screen");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    vi.advanceTimersByTime(1_000);
    expect(child.kill).toHaveBeenLastCalledWith("SIGKILL");
    expect(liveControlGate.begin()).toBe(false);
    child.emit("close", null);
    expect(liveControlGate.active).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it("cancels escalation on close and aborts an in-progress development build", async () => {
    vi.useFakeTimers();
    await openLiveControl(mac, notify);
    app.emit("before-quit");
    child.emit("close", 0);
    vi.advanceTimersByTime(2_000);
    expect(child.kill).toHaveBeenCalledTimes(1);
    const building = Promise.withResolvers<AbortSignal>();
    execFile.mockImplementationOnce((_file, _args, options, done) => {
      options.signal.addEventListener("abort", () => done(new Error("Stopped")));
      building.resolve(options.signal);
    });
    const starting = openLiveControl({ ...mac, isPackaged: false }, notify);
    const signal = await building.promise;
    power.emit("suspend");
    await starting;
    expect(signal.aborted).toBe(true);
    expect(rename).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith("/mock/live-build", { recursive: true, force: true });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it("builds the development helper without local speech until its library is staged", async () => {
    const previous = process.env.PERSI_LOCAL_SPEECH_BUILD;
    delete process.env.PERSI_LOCAL_SPEECH_BUILD;
    let args: string[] = [];
    execFile.mockImplementationOnce((_file, built: string[], _options, done) => {
      args = built;
      done(null);
    });
    try {
      await openLiveControl({ ...mac, isPackaged: false }, notify);
    } finally {
      if (previous !== undefined) process.env.PERSI_LOCAL_SPEECH_BUILD = previous;
    }
    expect(args).toContain("swiftc");
    expect(args).not.toContain("LIVE_LOCAL_SPEECH");
    expect(args.some((arg) => arg.includes("local-speech") || arg.endsWith(".a"))).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);
    child.emit("close", 0);
  });

  it("names the new Persi Jarvis when it holds control, not an open Live Control", async () => {
    expect(liveControlGate.begin("jarvis2")).toBe(true);
    try {
      await openLiveControl(mac, notify);
      expect(notify).toHaveBeenCalledWith("Stop Persi Jarvis (new) before opening Live Control.");
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      liveControlGate.end();
    }
  });

  it("ships a separate Mac executable and launches it without arguments, logs or provider credentials", async () => {
    const [voice, live] = macVoicePrograms("studio-voice");
    expect(voice.sources).toEqual(["native/voice/main.swift"]);
    expect(live.sources).toContain("native/live-control/main.swift");
    expect(live.sources).toContain("native/live-control/LiveHUD.swift");
    expect(live.sources).toContain("native/live-control/LiveSelection.swift");
    expect(live.sources.every((file) => !file.includes("/tests/"))).toBe(true);
    await openLiveControl(mac, notify);
    expect(spawn).toHaveBeenCalledWith(`/Resources/voice/${live.name}`, [], {
      stdio: ["pipe", "ignore", "ignore", "ignore"],
      env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG },
    });
    expect(notify).not.toHaveBeenCalled();
    await openLiveControl(mac, notify);
    expect(notify).toHaveBeenCalledWith("Live Control is already open.");
    expect(spawn).toHaveBeenCalledTimes(1);
    await expect(liveControlGate.withAgent(async () => true)).rejects.toThrow("Stop Live Control");
    child.emit("close", 0);
    expect(await liveControlGate.withAgent(async () => true)).toBe(true);
  });

  it.each(["lock-screen", "suspend", "user-did-resign-active", "before-quit"])(
    "closes stdin on %s and keeps the gate until process close",
    async (event) => {
      await openLiveControl(mac, notify);
      (event === "before-quit" ? app : power).emit(event);
      power.emit("suspend");
      expect(child.stdin.end).toHaveBeenCalledTimes(1);
      expect(liveControlGate.active).toBe(true);
      expect(liveControlGate.reserveController()).toBeNull();
      child.emit("close", 0);
      expect(liveControlGate.active).toBe(false);
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it("rejects other platforms, locked or unknown sessions, controllers and active screen viewers", async () => {
    await openLiveControl({ ...mac, platform: "win32" }, notify);
    await openLiveControl({ ...mac, platform: "linux" }, notify);
    expect(notify).not.toHaveBeenCalled();
    power.getSystemIdleState.mockReturnValueOnce("locked").mockReturnValueOnce("unknown");
    await openLiveControl(mac, notify);
    await openLiveControl(mac, notify);
    screenControlled.set(true);
    await openLiveControl(mac, notify);
    screenControlled.set(false);
    screenViewing.holdWindow(71, "another");
    await openLiveControl(mac, notify);
    screenViewing.release(71);
    await liveControlGate.withAgent(() => openLiveControl(mac, notify));
    expect(notify).toHaveBeenCalledTimes(5);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not start after the lock state changes", async () => {
    power.getSystemIdleState.mockReturnValueOnce("active").mockReturnValueOnce("locked");
    await openLiveControl(mac, notify);
    expect(spawn).not.toHaveBeenCalled();
    expect(liveControlGate.active).toBe(false);
  });

  it("recovers from both a synchronous failure and an asynchronous spawn error", async () => {
    spawn.mockImplementationOnce(() => {
      throw new Error("private detail");
    });
    await openLiveControl(mac, notify);
    expect(liveControlGate.active).toBe(false);
    Object.assign(child, { stdin: null });
    await openLiveControl(mac, notify);
    child.emit("error", new Error("private detail"));
    expect(liveControlGate.active).toBe(true);
    child.emit("close", -1);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls.flat().join("")).not.toContain("private detail");
    expect(liveControlGate.active).toBe(false);
  });
});

// Persi Jarvis on Windows (1954): every Windows path opens only with the build switch. The switch
// is injected per host (`liveAgentWindows`), never by changing `LIVE_AGENT_WINDOWS`.
const { LIVE_AGENT_WINDOWS } = await import("@specweave-studio/shared/liveAgent/protocol");
const {
  AGENT_RELEASE_WAIT_MS,
  WINDOWS_LIVE_CONTROL_ENV,
  liveControlHelperPath,
  windowsHelperPath,
} = await import("./LiveControl.ts");

const pc = {
  platform: "win32",
  isPackaged: true,
  resourcesPath: "C:\\Program Files\\Persi\\resources",
  rootDir: "C:\\src\\persi",
  liveAgentWindows: true,
} as const;
const packagedHelper = "C:\\Program Files\\Persi\\resources\\jarvis\\persi-live-control.exe";

describe("Persi Jarvis on Windows behind the build switch", () => {
  let child: ReturnType<typeof helper>;
  let channel: PassThrough;
  let end: AbortController;
  beforeEach(() => {
    child = helper();
    channel = new PassThrough();
    Object.assign(child, { stdio: [child.stdin, null, null, channel] });
    spawn.mockReset().mockReturnValue(child);
    notify.mockClear();
    power.getSystemIdleState.mockReturnValue("active");
    end = new AbortController();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    child.emit("close", 0);
    channel.destroy();
    // A test that proved the release gate holds lifts it, as the person's answer would.
    const held = liveControlGate.heldWarning();
    if (held) liveControlGate.acknowledgeHeldWarning(held);
    expect(liveControlGate.active).toBe(false);
    expect(power.eventNames()).toEqual([]);
    expect(app.eventNames()).toEqual([]);
  });

  const agent = (overrides: Partial<Parameters<typeof openAgentOverlay>[1]> = {}) => ({
    signal: end.signal,
    attach: vi.fn(),
    release: vi.fn(async () => {}),
    refused: vi.fn(),
    closed: vi.fn(),
    notify,
    ...overrides,
  });

  // `undefined` is the build's own switch: off until the parity run passes, then skipped.
  it.each([false, ...(LIVE_AGENT_WINDOWS ? [] : [undefined])])(
    "with the switch %s, Windows refuses as before, finds no helper and launches nothing",
    async (windows) => {
      const { liveAgentWindows: _on, ...unswitched } = pc;
      const off = windows === undefined ? unswitched : { ...unswitched, liveAgentWindows: windows };
      const session = agent();
      await openAgentOverlay(off, session);
      expect(session.refused).toHaveBeenCalledExactlyOnceWith("not_macos");
      expect(windowsHelperPath(off)).toBeNull();
      await expect(liveControlHelperPath(off, end.signal)).rejects.toThrow();
      expect(spawn).not.toHaveBeenCalled();
      expect(liveControlGate.active).toBe(false);
    },
  );

  it("keeps Live Control and project calls on macOS even with the switch on", async () => {
    await openLiveControl(pc, notify);
    expect(spawn).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(liveControlGate.active).toBe(false);
  });

  it("launches the packaged helper with only the Windows environment, its parent and fd 3", async () => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.stubEnv("LOCALAPPDATA", "C:\\Users\\person\\AppData\\Local");
    vi.stubEnv("LANG", "en_US.UTF-8");
    vi.stubEnv("HOME", "/should/not/pass");
    const session = agent();
    await openAgentOverlay(pc, session);
    expect(session.refused).not.toHaveBeenCalled();
    expect(session.attach).toHaveBeenCalledWith(channel);
    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      packagedHelper,
      ["--agent", "--parent-pid", String(process.pid)],
      {
        stdio: ["pipe", "ignore", "ignore", "pipe"],
        env: {
          LANG: "en_US.UTF-8",
          PERSI_AGENT_PIPE: "3",
          SystemRoot: "C:\\Windows",
          LOCALAPPDATA: "C:\\Users\\person\\AppData\\Local",
        },
      },
    );
    expect(liveControlGate.agentRunning).toBe(true);
    child.emit("close", 0);
    expect(session.closed).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the packaged helper", pc, {}, "x64", packagedHelper],
    [
      "a packaged app, never the override",
      pc,
      { [WINDOWS_LIVE_CONTROL_ENV]: "C:\\elsewhere\\helper.exe" },
      "x64",
      packagedHelper,
    ],
    [
      "the cargo build for x64",
      { ...pc, isPackaged: false },
      {},
      "x64",
      "C:\\src\\persi\\native\\live-control-windows\\target\\x86_64-pc-windows-msvc\\release\\persi-live-control.exe",
    ],
    [
      "the cargo build for arm64",
      { ...pc, isPackaged: false },
      {},
      "arm64",
      "C:\\src\\persi\\native\\live-control-windows\\target\\aarch64-pc-windows-msvc\\release\\persi-live-control.exe",
    ],
    ["no build for another CPU", { ...pc, isPackaged: false }, {}, "ia32", null],
    [
      "the override in development",
      { ...pc, isPackaged: false },
      { [WINDOWS_LIVE_CONTROL_ENV]: "D:\\build\\persi-live-control.exe" },
      "x64",
      "D:\\build\\persi-live-control.exe",
    ],
    [
      "no relative override",
      { ...pc, isPackaged: false },
      { [WINDOWS_LIVE_CONTROL_ENV]: "persi-live-control.exe" },
      "x64",
      null,
    ],
    [
      "no override that is not an executable",
      { ...pc, isPackaged: false },
      { [WINDOWS_LIVE_CONTROL_ENV]: "D:\\build\\persi-live-control.bat" },
      "x64",
      null,
    ],
    [
      "nothing with the switch off",
      { ...pc, isPackaged: false, liveAgentWindows: false },
      { [WINDOWS_LIVE_CONTROL_ENV]: "D:\\build\\persi-live-control.exe" },
      "x64",
      null,
    ],
    ["nothing on macOS", { ...mac, liveAgentWindows: true }, {}, "arm64", null],
  ] as const)("finds %s", (_name, host, env, arch, expected) => {
    expect(windowsHelperPath(host, env, arch)).toBe(expected);
  });

  it("stops the Windows helper in order: cancel, end stdin, wait for the drain, then kill", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    // A helper that never answers cancel and never exits.
    const release = vi.fn(() => {
      order.push("cancel");
      return new Promise<void>(() => {});
    });
    child.stdin.end.mockImplementation(() => order.push("end stdin"));
    child.kill.mockImplementation((signal: string) => order.push(`kill ${signal}`));
    const session = agent({ release, mayBeHeld: () => [] });
    await openAgentOverlay(pc, session);
    end.abort();
    expect(order).toEqual(["cancel"]);
    await vi.advanceTimersByTimeAsync(AGENT_RELEASE_WAIT_MS - 1);
    expect(order).toEqual(["cancel"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(["cancel", "end stdin"]);
    // No SIGTERM: on Windows it would be TerminateProcess and skip the helper's own release.
    await vi.advanceTimersByTimeAsync(AGENT_EXIT_DRAIN_MS - 1);
    expect(order).toEqual(["cancel", "end stdin"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(["cancel", "end stdin", "kill SIGKILL"]);
    expect(child.kill).not.toHaveBeenCalledWith("SIGTERM");
    child.emit("close", null);
    // The kill proved no release, so the held-input gate blocks the next start.
    expect(liveControlGate.active).toBe(false);
    expect(liveControlGate.releasePending).toEqual([]);
    const next = agent({ signal: new AbortController().signal, probe: true });
    await openAgentOverlay(pc, next);
    expect(next.refused).toHaveBeenCalledWith("gate_busy");
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("never kills a Windows helper that answers cancel and exits on stdin's end", async () => {
    vi.useFakeTimers();
    const release = vi.fn(async () => {});
    const session = agent({ release, mayBeHeld: () => null });
    await openAgentOverlay(pc, session);
    end.abort();
    expect(release).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(child.stdin.end).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
    child.emit("close", 0);
    await vi.advanceTimersByTimeAsync(AGENT_RELEASE_WAIT_MS + AGENT_EXIT_DRAIN_MS);
    expect(child.kill).not.toHaveBeenCalled();
    expect(liveControlGate.releasePending).toBeNull();
    expect(session.closed).toHaveBeenCalledTimes(1);
  });

  it.each(["lock-screen", "suspend"])("ends the Windows session on %s", async (event) => {
    const release = vi.fn(async () => {});
    const session = agent({ release });
    await openAgentOverlay(pc, session);
    power.emit(event);
    expect(release).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(child.stdin.end).toHaveBeenCalledTimes(1));
    expect(child.kill).not.toHaveBeenCalled();
    expect(liveControlGate.active).toBe(true);
    child.emit("close", 0);
    expect(liveControlGate.active).toBe(false);
    expect(session.closed).toHaveBeenCalledTimes(1);
  });
});
