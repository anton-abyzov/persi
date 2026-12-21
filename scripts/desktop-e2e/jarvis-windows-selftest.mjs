/**
 * Persi Jarvis on Windows, the built helper's self-test (increment 1954, T-09; parity rows 21,
 * 30 and 32):
 *
 *   PERSI_JARVIS_DESKTOP_E2E=1 node scripts/desktop-e2e/jarvis-windows-selftest.mjs <persi-live-control.exe>
 *
 * Node spawns the release exe the way Electron main does (apps/desktop/src/window/LiveControl.ts:
 * stdio ["pipe", "ignore", "ignore", "pipe"], PERSI_AGENT_PIPE=3, `--agent --parent-pid <pid>`)
 * and drives one session over slot 3: hello, permissions check, start, observe, a click and a type
 * in a scratch window this script creates, state, cancel. Then it closes stdin and requires one
 * `stop` event with `released: true` and exit code 0 within 2 s.
 *
 * The scratch window is a tiny WinForms program compiled here by Windows PowerShell's Add-Type,
 * so it is its own process (`jarvis-selftest-window.exe`), not a terminal and not Persi. Every
 * pointer and key event lands in that window; the script never touches anyone else's windows.
 *
 * It fails, never passes, when PERSI_JARVIS_DESKTOP_E2E=1 is missing, when this is not Windows,
 * when the session id is 0, when the console session differs, when a frame is missing, when a
 * record would be refused by the desktop's reader, when a pipe deadline passes or when any step
 * did not run. It prints `desktop:` lines with the session ids and `timing:` lines per step:
 * the parity targets are printed for comparison, only the pipe deadlines and the 2 s exit are
 * gates.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { encodeRequest, parseHelperMessage } from "../../packages/shared/src/liveAgent/protocol.ts";

const FLAG = "PERSI_JARVIS_DESKTOP_E2E";
const TITLE = "Persi Jarvis self-test";
const TYPED = "Persi Jarvis self-test on a PC";
const SCRATCH_EXE = "jarvis-selftest-window.exe";

/**
 * The desktop's own reply deadlines (`replyTimeoutMs` in apps/desktop/src/liveAgent/LiveAgentPipe.ts).
 * A type act gets 10 s here, the desktop adds a typing budget on top, so this gate is stricter.
 */
export const PIPE_DEADLINES_MS = {
  hello: 5_000,
  permissions: 10_000,
  start: 10_000,
  observe: 8_000,
  act: 10_000,
  cancel: 3_000,
};
/** AC-02: after stdin ends, the stop event and the exit come within 2 s. */
export const EXIT_DEADLINE_MS = 2_000;

/** Parity targets (design section 14), printed next to the measured times, never gates. */
export const TARGETS_MS = {
  start: 1_580, // row 30, Start Act
  observe: 1_900, // row 30, then first observation: from the start request to the first frame
  release: 1_200, // row 21, AGENT_RELEASE_WAIT_MS
  total: 1_590, // row 32, hello through cancel: the helper's own replies only
};

/** Every step, in order. A run that did not finish each of them is a failure. */
export const STEPS = [
  "preflight",
  "scratch",
  "session",
  "hello",
  "permissions",
  "start",
  "observe",
  "click",
  "type",
  "state",
  "cancel",
  "stop",
];

export class SelfTestFailure extends Error {}

const fail = (message) => {
  throw new SelfTestFailure(message);
};

const now = () => performance.now();
const ms = (value) => `${value.toFixed(1)} ms`;

/** A promise that rejects after `deadline` ms, and a way to cancel it. */
function within(promise, deadline, what) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new SelfTestFailure(`no ${what} within ${deadline} ms`)),
      deadline,
    );
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * The helper's records as the desktop reads them: every line must pass the desktop's Windows
 * reader. `next(pick, deadline, what)` returns the first kept or arriving record `pick` accepts.
 */
export function recordReader(stream, log = () => {}) {
  const kept = [];
  const waiters = [];
  let closed = false;
  let refused = null;
  const lines = NodeReadline.createInterface({ input: stream, crlfDelay: Infinity });
  const settle = () => {
    for (const waiter of waiters.slice()) {
      const index = kept.findIndex(waiter.pick);
      if (index >= 0) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(kept.splice(index, 1)[0]);
      } else if (closed) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.reject(
          new SelfTestFailure(refused ?? `the helper closed the pipe before ${waiter.what}`),
        );
      }
    }
  };
  lines.on("line", (line) => {
    const message = parseHelperMessage(line, "windows");
    if (message === null) {
      // The desktop closes the pipe on such a record; so does this reader.
      closed = true;
      refused ??= `the desktop would refuse this record: ${line.slice(0, 400)}`;
      settle();
      return;
    }
    if (closed) return;
    const record = JSON.parse(line);
    const shown = record.frame?.jpeg
      ? { ...record, frame: { ...record.frame, jpeg: "..." } }
      : record;
    log(`record: ${JSON.stringify(shown).slice(0, 600)}`);
    kept.push(record);
    settle();
  });
  lines.on("close", () => {
    closed = true;
    settle();
  });
  return {
    kept,
    next(pick, deadline, what) {
      return within(
        new Promise((resolve, reject) => {
          waiters.push({ pick, resolve, reject, what });
          settle();
        }),
        deadline,
        what,
      );
    },
  };
}

/** Spawns the helper exactly as Electron main does on Windows. */
export function spawnHelper(helper, parentPid = process.pid) {
  const child = NodeChildProcess.spawn(helper, ["--agent", "--parent-pid", String(parentPid)], {
    stdio: ["pipe", "ignore", "ignore", "pipe"],
    env: {
      LANG: process.env.LANG,
      PERSI_AGENT_PIPE: "3",
      SystemRoot: process.env.SystemRoot,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
    },
  });
  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal, at: now() })),
  );
  return { child, exited };
}

/** Sends requests with increasing ids; each one must pass the desktop's Windows encoder. */
export function requestWriter(stream) {
  let id = 0;
  return (body) => {
    id += 1;
    const request = { id, ...body };
    const line = encodeRequest(request, "windows");
    if (line === null) fail(`the desktop would refuse to send ${JSON.stringify(request)}`);
    stream.write(`${line}\n`);
    return id;
  };
}

// ---------------------------------------------------------------------------------------------
// The scratch window

const SCRATCH_SOURCE = String.raw`
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public static class PersiJarvisSelfTestWindow {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hwnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
  [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
  [DllImport("kernel32.dll")] static extern bool ProcessIdToSessionId(uint pid, out uint session);

  static readonly object Gate = new object();

  static void Emit(string json) {
    lock (Gate) { Console.Out.WriteLine(json); Console.Out.Flush(); }
  }

  static uint SessionOf(uint pid) {
    uint session;
    return ProcessIdToSessionId(pid, out session) ? session : uint.MaxValue;
  }

  // Asks for the front without sending any input: attach to the front thread only if needed.
  static bool Front(IntPtr hwnd) {
    SetForegroundWindow(hwnd);
    if (GetForegroundWindow() == hwnd) return true;
    uint pid;
    uint front = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    uint me = GetCurrentThreadId();
    if (front != 0 && front != me) {
      AttachThreadInput(me, front, true);
      BringWindowToTop(hwnd);
      SetForegroundWindow(hwnd);
      AttachThreadInput(me, front, false);
    }
    return GetForegroundWindow() == hwnd;
  }

  // args: title, the text the test types, the driver's pid.
  [STAThread]
  public static void Main(string[] args) {
    SetProcessDPIAware();
    string title = args[0];
    string expected = args[1];
    uint driver = uint.Parse(args[2]);
    Form form = new Form();
    form.Text = title;
    form.TopMost = true;
    form.BackColor = Color.FromArgb(255, 0, 255);
    form.StartPosition = FormStartPosition.Manual;
    form.Location = new Point(120, 120);
    form.Size = new Size(640, 420);
    TextBox box = new TextBox();
    box.Multiline = true;
    box.Dock = DockStyle.Top;
    box.Height = 180;
    form.Controls.Add(box);
    box.MouseDown += delegate { Emit("{\"event\":\"click\"}"); };
    box.TextChanged += delegate {
      Emit("{\"event\":\"text\",\"length\":" + box.TextLength + ",\"match\":" + (box.Text == expected ? "true" : "false") + "}");
    };
    form.Shown += delegate {
      IntPtr hwnd = form.Handle;
      bool front = Front(hwnd);
      Point center = box.PointToScreen(new Point(box.Width / 2, box.Height / 2));
      Rectangle client = form.RectangleToScreen(form.ClientRectangle);
      Rectangle screen = Screen.FromHandle(hwnd).Bounds;
      uint own = SessionOf(GetCurrentProcessId());
      Emit("{\"event\":\"ready\",\"pid\":" + GetCurrentProcessId()
        + ",\"front\":" + (front ? "true" : "false")
        + ",\"edit\":{\"x\":" + center.X + ",\"y\":" + center.Y + "}"
        + ",\"client\":{\"x\":" + client.X + ",\"y\":" + client.Y + ",\"w\":" + client.Width + ",\"h\":" + client.Height + "}"
        + ",\"screen\":{\"x\":" + screen.X + ",\"y\":" + screen.Y + ",\"w\":" + screen.Width + ",\"h\":" + screen.Height + "}"
        + ",\"session\":" + own + ",\"driverSession\":" + SessionOf(driver)
        + ",\"console\":" + WTSGetActiveConsoleSessionId() + "}");
      // The end of stdin closes the window; so does a stuck run after two minutes.
      Thread reader = new Thread(delegate () {
        try { while (Console.In.ReadLine() != null) { } } catch (Exception) { }
        try { form.BeginInvoke(new MethodInvoker(form.Close)); } catch (Exception) { }
      });
      reader.IsBackground = true;
      reader.Start();
    };
    System.Windows.Forms.Timer cap = new System.Windows.Forms.Timer();
    cap.Interval = 120000;
    cap.Tick += delegate { form.Close(); };
    cap.Start();
    Application.Run(form);
  }
}
`;

/** Compiles the scratch window with Windows PowerShell 5.1 (pwsh cannot write an exe). */
function compileScratch(directory) {
  const source = NodePath.join(directory, "scratch.cs");
  const exe = NodePath.join(directory, SCRATCH_EXE);
  NodeFS.writeFileSync(source, SCRATCH_SOURCE);
  const powershell = NodePath.win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const result = NodeChildProcess.spawnSync(
    powershell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      "Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:PERSI_SELFTEST_SOURCE)) -ReferencedAssemblies System,System.Windows.Forms,System.Drawing -OutputAssembly $env:PERSI_SELFTEST_EXE -OutputType WindowsApplication",
    ],
    {
      env: { ...process.env, PERSI_SELFTEST_SOURCE: source, PERSI_SELFTEST_EXE: exe },
      encoding: "utf8",
      windowsHide: true,
      timeout: 120_000,
    },
  );
  if (result.status !== 0 || !NodeFS.existsSync(exe)) {
    fail(
      `could not compile the scratch window: ${result.error?.message ?? ""} ${result.stderr ?? ""} ${result.stdout ?? ""}`.trim(),
    );
  }
  return exe;
}

/** Starts the scratch window; its stdout is one JSON line per event. */
function startScratch(exe) {
  const child = NodeChildProcess.spawn(exe, [TITLE, TYPED, String(process.pid)], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const events = [];
  const waiters = [];
  const lines = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    events.push(event);
    for (const waiter of waiters.slice()) {
      if (waiter.pick(event)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(event);
      }
    }
  });
  return {
    child,
    next(pick, deadline, what) {
      const seen = events.find(pick);
      if (seen) return Promise.resolve(seen);
      return within(new Promise((resolve) => waiters.push({ pick, resolve })), deadline, what);
    },
  };
}

/** A physical screen point in frame pixels (design section 4, rule 3; displays.rs `to_frame`). */
export function toFrame(point, screen, frame) {
  const sx = frame.width / screen.w;
  const sy = frame.height / screen.h;
  return {
    x: Math.min(frame.width - 1, Math.floor((point.x - screen.x + 0.5) * sx)),
    y: Math.min(frame.height - 1, Math.floor((point.y - screen.y + 0.5) * sy)),
  };
}

/** A base64 JPEG: starts with SOI, ends with EOI. */
function isJpeg(base64) {
  const bytes = Buffer.from(base64, "base64");
  return (
    bytes.length > 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9
  );
}

// ---------------------------------------------------------------------------------------------
// The run

export async function runSelfTest({
  helper,
  env = process.env,
  // oxlint-disable-next-line studio/no-global-process-runtime -- a standalone check script, outside the Effect runtime.
  platform = process.platform,
  log = console.log,
}) {
  const done = [];
  const step = (name) => {
    done.push(name);
    log(`step: ${name} ok`);
  };
  const cleanup = [];
  try {
    // Preflight: never a pass without a real desktop.
    if (env[FLAG] !== "1")
      fail(`${FLAG}=1 is required: this test drives a real desktop and must not pass without one`);
    if (platform !== "win32") fail(`this self-test needs Windows; this is ${platform}`);
    // A relative path is read from the current folder, as the spec's Test command passes it.
    const exe = helper ? NodePath.resolve(helper) : null;
    if (!exe || !NodeFS.existsSync(exe)) fail(`no built helper at ${String(exe ?? helper)}`);
    step("preflight");

    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-jarvis-selftest-"));
    cleanup.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
    const scratch = startScratch(compileScratch(directory));
    cleanup.push(async () => {
      if (scratch.child.exitCode !== null) return;
      const gone = new Promise((resolve) => scratch.child.once("exit", resolve));
      scratch.child.stdin.end();
      await within(gone, 2_000, "scratch exit").catch(() => scratch.child.kill());
    });
    const ready = await scratch.next((e) => e.event === "ready", 15_000, "scratch window");
    if (!ready.front) fail("the scratch window could not come to the front");
    step("scratch");

    // The session: the interactive one, attached to the physical console.
    log(
      `desktop: session ${ready.session}, driver session ${ready.driverSession}, active console session ${ready.console}`,
    );
    if (ready.session === 0 || ready.driverSession === 0)
      fail("session 0 has no interactive desktop");
    if (ready.session !== ready.driverSession)
      fail("the scratch window and this script run in different sessions");
    if (ready.session !== ready.console) {
      fail(`session ${ready.session} is not the active console session ${ready.console}`);
    }
    step("session");

    const { child, exited } = spawnHelper(exe);
    // On a failure, end stdin first so the helper releases what it holds; a kill on Windows is
    // TerminateProcess and would skip that.
    cleanup.push(async () => {
      if (child.exitCode !== null) return;
      child.stdin.end();
      await within(exited, EXIT_DEADLINE_MS, "exit").catch(() => child.kill());
    });
    const pipe = child.stdio[3];
    if (!pipe) fail("the helper has no slot 3 pipe");
    const records = recordReader(pipe, log);
    const send = requestWriter(pipe);
    const reply = (id, deadline, what) => records.next((r) => r.id === id, deadline, what);
    const timings = {};

    // hello
    const began = now();
    let t = now();
    const hello = await reply(
      send({ op: "hello", version: 7, mode: "act" }),
      PIPE_DEADLINES_MS.hello,
      "hello reply",
    );
    timings.hello = now() - t;
    if (hello.error) fail(`hello failed: ${hello.error}`);
    if (hello.version !== 7 || hello.platform !== "windows")
      fail(`hello is not a Windows version 7 reply: ${JSON.stringify(hello)}`);
    for (const capability of ["capture", "input", "takeover"]) {
      if (!hello.capabilities.includes(capability))
        fail(`hello does not list ${capability}: ${hello.capabilities.join(", ")}`);
    }
    step("hello");

    // permissions check
    t = now();
    const permissions = await reply(
      send({ op: "permissions", action: "check" }),
      PIPE_DEADLINES_MS.permissions,
      "permissions reply",
    );
    timings.permissions = now() - t;
    if (permissions.error) fail(`permissions check failed: ${permissions.error}`);
    for (const name of ["screen", "accessibility", "inputMonitoring"]) {
      if (permissions.permissions?.[name] !== "granted") {
        fail(`permission ${name} is ${String(permissions.permissions?.[name])}, not granted`);
      }
    }
    step("permissions");

    // start
    t = now();
    const startSent = t;
    const started = await reply(
      send({
        op: "start",
        mode: "act",
        speak: false,
        recipients: ["Persi"],
        share: { kind: "screen" },
      }),
      PIPE_DEADLINES_MS.start,
      "start reply",
    );
    timings.start = now() - t;
    if (started.started !== true) fail(`start did not start: ${JSON.stringify(started)}`);
    step("start");

    // observe: a frame of the scratch window in front
    t = now();
    const seen = await reply(
      send({ op: "observe", elements: true }),
      PIPE_DEADLINES_MS.observe,
      "observe reply",
    );
    timings.observe = now() - t;
    timings.firstObservation = now() - startSent;
    if (seen.error || seen.withheld) fail(`observe gave no frame: ${seen.error ?? seen.withheld}`);
    if (typeof seen.obs !== "string" || !seen.frame || !isJpeg(seen.frame.jpeg))
      fail("observe returned no JPEG frame");
    if (seen.app?.pid !== ready.pid)
      fail(
        `the frame's front app is pid ${String(seen.app?.pid)}, not the scratch window ${ready.pid}`,
      );
    if (seen.window?.title !== TITLE)
      fail(`the frame's front window is "${String(seen.window?.title)}"`);
    const edit = toFrame(ready.edit, ready.screen, seen.frame);
    const box = seen.window.frame;
    if (
      box &&
      !(edit.x >= box.x && edit.x < box.x + box.w && edit.y >= box.y && edit.y < box.y + box.h)
    ) {
      fail(
        `the edit at ${edit.x},${edit.y} is outside the scratch window's frame ${JSON.stringify(box)}`,
      );
    }
    step("observe");

    // one click into the edit, acknowledged by the helper and seen by the window
    t = now();
    const clicked = await reply(
      send({
        op: "act",
        obs: seen.obs,
        dryRun: false,
        command: { verb: "click", x: edit.x, y: edit.y, button: "left", count: 1 },
      }),
      PIPE_DEADLINES_MS.act,
      "click reply",
    );
    timings.click = now() - t;
    if (clicked.outcome !== "done") fail(`the click was not done: ${JSON.stringify(clicked)}`);
    await scratch.next((e) => e.event === "click", 2_000, "the click in the scratch window");
    step("click");

    t = now();
    const typed = await reply(
      send({ op: "act", obs: seen.obs, dryRun: false, command: { verb: "type", text: TYPED } }),
      PIPE_DEADLINES_MS.act,
      "type reply",
    );
    timings.type = now() - t;
    if (typed.outcome !== "done") fail(`the typing was not done: ${JSON.stringify(typed)}`);
    await scratch.next(
      (e) => e.event === "text" && e.match === true,
      2_000,
      "the typed text in the scratch window",
    );
    step("type");

    // state has no reply; the cancel after it proves the helper read it and kept going.
    const stateId = send({ op: "state", state: "thinking" });
    step("state");

    t = now();
    const cancelled = await reply(
      send({ op: "cancel", generation: 1 }),
      PIPE_DEADLINES_MS.cancel,
      "cancel reply",
    );
    timings.cancel = now() - t;
    timings.wall = now() - began;
    // Row 32 measures the pipe: the helper's own replies, not the waits for the scratch window.
    timings.total = ["hello", "permissions", "start", "observe", "click", "type", "cancel"]
      .map((name) => timings[name])
      .reduce((sum, value) => sum + value, 0);
    if (cancelled.stopped !== true || cancelled.released !== true)
      fail(`cancel did not stop and release: ${JSON.stringify(cancelled)}`);
    if (records.kept.some((r) => r.id === stateId)) fail("state got a reply; it must not");
    step("cancel");

    // the end of stdin: one stop event, released, and the exit within 2 s
    const ended = now();
    const stopEvent = records.next(
      (r) => r.event === "stop",
      EXIT_DEADLINE_MS,
      "stop event after stdin ended",
    );
    child.stdin.end();
    const stop = await stopEvent;
    timings.stop = now() - ended;
    if (stop.reason !== "pipe_closed" || stop.released !== true)
      fail(`the stop is not a released pipe_closed stop: ${JSON.stringify(stop)}`);
    const exit = await within(
      exited,
      Math.max(1, EXIT_DEADLINE_MS - (now() - ended)),
      "exit after stdin ended",
    );
    timings.exit = exit.at - ended;
    if (exit.code !== 0) fail(`the helper exited with ${String(exit.code)} ${String(exit.signal)}`);
    if (records.kept.some((r) => r.event === "stop")) fail("more than one stop event");
    step("stop");

    log(`timing: hello ${ms(timings.hello)} (gate ${PIPE_DEADLINES_MS.hello} ms)`);
    log(
      `timing: permissions ${ms(timings.permissions)} (gate ${PIPE_DEADLINES_MS.permissions} ms)`,
    );
    log(
      `timing: start ${ms(timings.start)} (target ${TARGETS_MS.start} ms, gate ${PIPE_DEADLINES_MS.start} ms)`,
    );
    log(`timing: observe ${ms(timings.observe)} (gate ${PIPE_DEADLINES_MS.observe} ms)`);
    log(
      `timing: start through first observation ${ms(timings.firstObservation)} (target ${TARGETS_MS.observe} ms)`,
    );
    log(`timing: click ${ms(timings.click)} (gate ${PIPE_DEADLINES_MS.act} ms)`);
    log(`timing: type ${ms(timings.type)} (gate ${PIPE_DEADLINES_MS.act} ms)`);
    log(
      `timing: cancel ${ms(timings.cancel)} (release target ${TARGETS_MS.release} ms, gate ${PIPE_DEADLINES_MS.cancel} ms)`,
    );
    log(
      `timing: hello through cancel, helper replies only ${ms(timings.total)} (target ${TARGETS_MS.total} ms)`,
    );
    log(
      `timing: hello through cancel, wall clock with the scratch window waits ${ms(timings.wall)} (no target)`,
    );
    log(
      `timing: stdin end to stop event ${ms(timings.stop)}, to exit ${ms(timings.exit)} (gate ${EXIT_DEADLINE_MS} ms)`,
    );
  } finally {
    for (const undo of cleanup.toReversed()) {
      try {
        await undo();
      } catch {
        // Cleanup never hides the run's own result.
      }
    }
  }
  const missing = STEPS.filter((name) => !done.includes(name));
  if (missing.length > 0 || done.join() !== STEPS.join())
    fail(`steps did not all run in order; missing ${missing.join(", ")}`);
  return done;
}

const invoked =
  process.argv[1] &&
  NodeURL.pathToFileURL(NodePath.resolve(process.argv[1])).href === import.meta.url;
if (invoked) {
  runSelfTest({ helper: process.argv[2] }).then(
    () => {
      console.log("selftest: PASS");
      process.exit(0);
    },
    (error) => {
      console.error(`selftest: FAIL ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    },
  );
}
