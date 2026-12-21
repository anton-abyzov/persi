// @effect-diagnostics nodeBuiltinImport:off -- The pipe rig uses a Node duplex stream.
// @effect-diagnostics globalTimers:off -- The fake clock runs short loop waits on the next tick.
/**
 * The desktop's glue for Persi Jarvis on Windows (increment 1954): the pipe, the loop, the session,
 * the settings bridge and the menu, each given the Windows platform by injection. The build switch
 * stays off; nothing here runs a helper, a screen or a real PC. A macOS control sits beside each
 * Windows case where the platform changes the answer.
 */
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";

import {
  LIVE_AGENT_PROTOCOL_VERSION,
  encodeHelperMessage,
  type AgentCommand,
  type HelperReply,
  type HelperReplyOp,
  type LiveAgentCapability,
  type LiveAgentConfig,
  type LiveAgentGrant,
  type LiveAgentShare,
  type LiveAgentStreamChunk,
  type LiveAgentTurnRequest,
  type ObserveFrame,
} from "@specweave-studio/shared/liveAgent/protocol";
import type { LiveAgentPlatform } from "@specweave-studio/shared/liveAgent/platform";
import { describe, expect, it, vi } from "vite-plus/test";

import type { HelperRequestBody } from "./LiveAgentPipe.ts";
import type { TurnResult } from "./LiveAgentServer.ts";
import type { LiveAgentShortcut } from "./liveAgentShortcut.ts";

const spawn = vi.fn();
const app = new NodeEvents.EventEmitter();
const power = Object.assign(new NodeEvents.EventEmitter(), {
  getSystemIdleState: vi.fn(() => "active"),
});
vi.mock("electron", () => ({ app, powerMonitor: power }));
vi.mock("node:child_process", () => ({ spawn, execFile: vi.fn() }));
vi.mock("../electron/DesktopOffscreen.ts", () => ({ isDesktopOffscreenTest: () => false }));

const { LiveAgentPipe } = await import("./LiveAgentPipe.ts");
const { LiveAgentLoop, WITHHELD_TEXT, WITHHELD_TEXT_PC, speechFallbackText } =
  await import("./liveAgentLoop.ts");
const {
  LiveAgentSessions,
  START_NO_PERMISSION,
  START_NO_PERMISSION_PC,
  LIVE_VOICE_HELPER_TEXT,
  PLAN_VOICE_HELPER_TEXT,
  speechUnavailableText,
  voiceHelperText,
} = await import("./LiveAgentSession.ts");
const { makeLiveAgentSettingsBridge } = await import("./liveAgentSettingsBridge.ts");
const { localSpeechModelFolder, localSpeechModelFolderOn } = await import("./localSpeechModel.ts");
const { RecentTargets } = await import("./liveAgentFollowUp.ts");
const { LiveAgentServer, LIVE_AGENT_WINDOWS_MIN_BUILD, windowsBuildOf } =
  await import("./LiveAgentServer.ts");
const { liveAgentMenuItemShown } = await import("../window/DesktopApplicationMenu.ts");

const PC_MODEL_FOLDER =
  "C:\\Users\\alice\\AppData\\Roaming\\Persi\\voice\\parakeet-tdt-0.6b-v3-int8";

// The pipe ----------------------------------------------------------------------------------

/** A helper end that records what the desktop wrote and lets the test write lines back. */
function helperStream() {
  const written: string[] = [];
  const socket = new NodeStream.Duplex({
    read() {},
    write(chunk: Buffer | string, _encoding, done) {
      written.push(chunk.toString());
      done();
    },
  });
  return { socket, written, send: (line: string) => socket.push(line) };
}

function pipeOn(platform: LiveAgentPlatform | undefined) {
  const stream = helperStream();
  const closed: string[] = [];
  const pipe = new LiveAgentPipe(stream.socket, {
    ...(platform === undefined ? {} : { platform }),
    onEvent: () => undefined,
    onClose: (reason) => closed.push(reason),
  });
  return { pipe, closed, ...stream };
}

const windowsHello = (id: number) =>
  encodeHelperMessage(
    {
      id,
      op: "hello",
      version: LIVE_AGENT_PROTOCOL_VERSION,
      capabilities: ["capture", "input", "takeover"],
      permissions: {
        microphone: "granted",
        speech: "notRequired",
        screen: "granted",
        accessibility: "granted",
        inputMonitoring: "granted",
      },
      platform: "windows",
    } as unknown as HelperReply,
    "windows",
  )!;

const helloRequest = {
  op: "hello",
  version: LIVE_AGENT_PROTOCOL_VERSION,
  mode: "act",
  speechBackend: "parakeet-v3",
  speechModel: PC_MODEL_FOLDER,
} as const;

describe("the pipe reads and writes with its helper's platform", () => {
  it("sends a Windows hello with a drive-path model folder and reads the Windows reply", async () => {
    const { pipe, written, send, closed } = pipeOn("windows");
    const reply = pipe.request(helloRequest);
    expect(JSON.parse(written[0]!)).toMatchObject({ id: 1, speechModel: PC_MODEL_FOLDER });
    send(windowsHello(1));
    expect(await reply).toMatchObject({ op: "hello", platform: "windows" });
    expect(closed).toEqual([]);
    pipe.close();
  });

  it("keeps the macOS readers when no platform is given", async () => {
    const { pipe, written, send, closed } = pipeOn(undefined);
    // The Mac request reader refuses a drive path: nothing is written and the pipe stays up.
    await expect(pipe.request(helloRequest)).rejects.toThrow("Refused to send an invalid hello.");
    expect(written).toEqual([]);
    expect(pipe.closed).toBe(false);
    // A Mac reply reader refuses `platform: "windows"`: the helper is not trusted.
    const hello = pipe.request({ op: "hello", version: LIVE_AGENT_PROTOCOL_VERSION, mode: "act" });
    send(windowsHello(1));
    await expect(hello).rejects.toThrow("malformed");
    expect(closed).toEqual(["malformed"]);
  });
});

// The loop ----------------------------------------------------------------------------------

const screenGrant: LiveAgentGrant = {
  share: { kind: "screen" },
  session: "session-0001",
  expiresAtMs: Number.MAX_SAFE_INTEGER,
  configVersion: 1,
  provider: "openai",
  model: "test-model",
  mode: "act",
  decider: "off",
  recipients: ["OpenAI"],
  grid: false,
  capUsd: 2,
};

/** A synthetic note app, shared alone: no terminal inside, so keys need no known focus. */
const NOTES: Extract<LiveAgentShare, { kind: "app" }> = {
  kind: "app",
  name: "Obsidian",
  bundleId: "obsidian.exe",
  path: "C:\\Users\\alice\\AppData\\Local\\Programs\\Obsidian\\Obsidian.exe",
};

const look = (app: { name: string; bundleId: string }, over: Partial<ObserveFrame> = {}) => ({
  obs: "obs-1",
  controlsComplete: true,
  frame: { jpeg: "AAAA", width: 1280, height: 800 },
  t: 10,
  cursor: { x: 100, y: 200 },
  app: { ...app, pid: 7 },
  window: { id: 4, title: "notes.txt", frame: { x: 0, y: 40, w: 1280, h: 760 } },
  focused: null,
  elements: [{ n: 1, role: "Edit", name: "Text editor", x: 40, y: 80, w: 1200, h: 680 }],
  ...over,
});

type Answer = (body: HelperRequestBody) => object | Promise<object>;
type Script = (onChunk: (chunk: LiveAgentStreamChunk) => void) => Promise<TurnResult>;
const reply =
  (...lines: string[]): Script =>
  async (onChunk) => {
    onChunk({ t: "text", v: lines.map((line) => `${line}\n`).join("") });
    return { ok: true, end: { reason: "stop" } };
  };

function rig(options: {
  platform?: LiveAgentPlatform;
  grant?: LiveAgentGrant;
  observe?: Answer;
  turns?: Script[];
  capabilities?: readonly LiveAgentCapability[];
  answers?: Partial<Record<HelperReplyOp, Answer>>;
  home?: string;
  followUp?: InstanceType<typeof RecentTargets>;
  clock?: { now: number };
}) {
  const sent: HelperRequestBody[] = [];
  const rows: unknown[] = [];
  const turnRequests: LiveAgentTurnRequest[] = [];
  const scripts = [...(options.turns ?? [])];
  const clock = options.clock ?? { now: 1_000 };
  const front = { name: NOTES.name, bundleId: NOTES.bundleId };
  const answers: Partial<Record<HelperReplyOp, Answer>> = {
    observe: options.observe ?? (() => look(front)),
    act: () => ({ outcome: "done", t: 20 }),
    waitChange: () => ({ changed: true, atTarget: true, t: 30 }),
    fly: () => ({ landed: true }),
    ink: () => ({ drawn: true, t: 25 }),
    say: () => ({ spoken: true, t: 26 }),
    // A pill the person would approve, so a step that asks first still runs.
    confirm: () => ({ answer: "approve" }),
    cancel: () => ({ stopped: true, released: true }),
    ...options.answers,
  };
  const server = {
    turn: vi.fn(
      async (
        request: LiveAgentTurnRequest,
        _signal: AbortSignal,
        onChunk: (chunk: LiveAgentStreamChunk) => void,
      ) => {
        turnRequests.push(request);
        return (scripts.shift() ?? reply("done"))(onChunk);
      },
    ),
    decide: vi.fn(async () => null),
    handoff: vi.fn(async () => ({ ok: false }) as const),
    handoffStatus: vi.fn(async () => ({ ok: false }) as const),
  };
  const loop = new LiveAgentLoop(
    {
      helper: {
        request: (body) => {
          sent.push(body);
          const answer = answers[body.op] ?? (() => ({ error: "unsupported" }));
          return Promise.resolve(answer(body)).then(
            (value) => ({ id: sent.length, op: body.op, ...value }) as never,
          );
        },
        notify: () => true,
      },
      server,
      capabilities: options.capabilities ?? [],
      grants: { grant: options.grant ?? screenGrant, check: async () => true },
      speak: false,
      confirmSeconds: 8,
      now: () => clock.now,
      after: (ms, run) => {
        if (ms > 5_000) return () => undefined;
        const timer = setTimeout(() => {
          clock.now += ms;
          run();
        }, 0);
        return () => clearTimeout(timer);
      },
      record: (row) => {
        if (row.scope !== "act") rows.push(row);
      },
      lost: vi.fn(),
      modeChanged: vi.fn(),
      requestId: () => "request-0001",
      ...(options.followUp === undefined ? {} : { followUp: options.followUp }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.home === undefined
        ? {}
        : {
            files: {
              home: options.home,
              reader: { kind: async () => null, read: async () => null },
            },
          }),
    },
    "act",
  );
  const acts = () =>
    sent.flatMap((body) => (body.op === "act" ? [body.command] : [])) as AgentCommand[];
  const says = () => sent.flatMap((body) => (body.op === "say" ? [body.text] : []));
  const typed = (text: string) => loop.handle({ event: "typed", text });
  const done = () => vi.waitFor(() => expect(rows).toHaveLength(1));
  return { loop, sent, rows, turnRequests, server, acts, says, typed, done };
}

describe("the loop plans and checks for the helper's platform", () => {
  it.each([
    ["windows", { platform: "windows" }],
    [undefined, {}],
  ] as const)("a turn for platform %s carries %j", async (platform, expected) => {
    const r = rig(platform === undefined ? {} : { platform });
    r.typed("what is on the screen");
    await r.done();
    const request = r.turnRequests[0]!;
    expect(request).toMatchObject(expected);
    if (platform === undefined) expect(request).not.toHaveProperty("platform");
  });

  it.each(["elevated_front", "secure_desktop", "locked"] as const)(
    "a PC look withheld as %s is said in PC words and never reaches the planner",
    async (withheld) => {
      const r = rig({ platform: "windows", observe: () => ({ withheld }) });
      r.typed("click the search box");
      await r.done();
      expect(r.server.turn).not.toHaveBeenCalled();
      expect(r.acts()).toEqual([]);
      expect(r.says()).toEqual([WITHHELD_TEXT_PC[withheld]]);
    },
  );

  it("keeps the Mac words for a Mac look, and the PC words name no Mac", async () => {
    const r = rig({ observe: () => ({ withheld: "locked" }) });
    r.typed("click the search box");
    await r.done();
    expect(r.says()).toEqual([WITHHELD_TEXT.locked]);
    expect(WITHHELD_TEXT.locked).toBe("This Mac is locked. Unlock it and ask again.");
    expect(WITHHELD_TEXT_PC.elevated_front).toBe(
      "Persi Jarvis can't see or use a window that runs as administrator.",
    );
    for (const text of Object.values(WITHHELD_TEXT_PC)) {
      expect(text).not.toMatch(/\bMac\b|Studio|\u2014/);
    }
  });

  it("checks a one-app PC share with the Windows share form and chords", async () => {
    const grant = { ...screenGrant, share: NOTES };
    // In scope: the Windows share form is current, so an ordinary chord runs.
    const stays = rig({ platform: "windows", grant, turns: [reply("press ctrl+s", "done")] });
    stays.typed("save the file");
    await stays.done();
    expect(stays.acts()).toMatchObject([{ verb: "press", keys: ["ctrl", "s"] }]);
    // Alt+Tab leaves the shared app on Windows: it never reaches the helper.
    const leaves = rig({ platform: "windows", grant, turns: [reply("press alt+tab", "done")] });
    leaves.typed("use the shortcut for the next window");
    await leaves.done();
    expect(leaves.acts()).toEqual([]);
    expect(leaves.says()).toEqual(["I'm only using Obsidian."]);
  });

  it("applies the Windows safety rules on a PC only: no typing into a Windows terminal", async () => {
    const terminal = { name: "Windows Terminal", bundleId: "windowsterminal.exe" };
    const run = async (platform: LiveAgentPlatform | undefined) => {
      const r = rig({
        ...(platform === undefined ? {} : { platform }),
        observe: () => look(terminal),
        turns: [reply('type "dir"', "done")],
      });
      r.typed("list the files");
      await r.done();
      return { types: r.acts().filter((command) => command.verb === "type"), rows: r.rows };
    };
    const pc = await run("windows");
    expect(pc.types).toEqual([]);
    expect(pc.rows[0]).toMatchObject({ refusals: ["terminal"] });
    // The control: the Mac rules know no Windows terminal id, so the Mac loop types.
    expect((await run(undefined)).types).toMatchObject([{ verb: "type", text: "dir" }]);
  });

  const OPEN_CAPABILITIES: readonly LiveAgentCapability[] = ["apps", "folders", "facts"];
  const WORD = { bundleId: "winword.exe", names: ["Microsoft Word"], running: false };

  it("opens a PC app by its executable name, which the Mac names never match", async () => {
    const run = async (platform: LiveAgentPlatform | undefined) => {
      const r = rig({
        ...(platform === undefined ? {} : { platform }),
        capabilities: OPEN_CAPABILITIES,
        answers: {
          apps: () => ({ generation: 1, apps: [WORD] }),
          folders: () => ({ folders: [], complete: true }),
        },
      });
      r.typed("open winword");
      await r.done();
      return r;
    };
    const pc = await run("windows");
    expect(pc.acts()).toMatchObject([{ verb: "open", name: "winword.exe" }]);
    expect(pc.server.turn).not.toHaveBeenCalled();
    // The control: the Mac names know no executable stem, so the open is not settled locally.
    expect((await run(undefined)).acts()).not.toContainEqual(
      expect.objectContaining({ verb: "open", name: "winword.exe" }),
    );
  });

  it("opens a known PC folder under the profile from the loop's home", async () => {
    const run = async (platform: LiveAgentPlatform | undefined) => {
      const r = rig({
        ...(platform === undefined ? {} : { platform }),
        capabilities: OPEN_CAPABILITIES,
        home: "C:\\Users\\alice",
        answers: {
          apps: () => ({ generation: 1, apps: [WORD] }),
          folders: () => ({ folders: [], complete: true }),
        },
      });
      r.typed("open my downloads folder");
      await r.done();
      return r;
    };
    const pc = await run("windows");
    expect(pc.acts()).toMatchObject([
      { verb: "openFolder", path: "C:\\Users\\alice\\Downloads", app: null },
    ]);
    // The control: macOS has no known-folder rule and no drive path, so nothing opens.
    expect((await run(undefined)).acts()).toEqual([]);
  });

  const EDGE = { name: "Microsoft Edge", bundleId: "msedge.exe" };

  it("runs a PC's instant commands with Ctrl and Alt chords in a Windows browser, never Cmd", async () => {
    const run = async (platform: LiveAgentPlatform | undefined, text: string) => {
      const r = rig({
        ...(platform === undefined ? {} : { platform }),
        observe: () => look(EDGE),
      });
      r.typed(text);
      await r.done();
      return r;
    };
    for (const [text, keys] of [
      ["go back", ["alt", "left"]],
      ["go forward", ["alt", "right"]],
      ["refresh the page", ["ctrl", "r"]],
      ["open a new tab", ["ctrl", "t"]],
    ] as const) {
      const pc = await run("windows", text);
      expect(pc.acts(), text).toMatchObject([{ verb: "press", keys }]);
      expect(pc.server.turn, text).not.toHaveBeenCalled();
    }
    // The control: the Mac loop reads no Windows browser id as a browser, so the planner plans.
    expect((await run(undefined, "go back")).server.turn).toHaveBeenCalled();
  });

  it("names Persi's zoom shortcuts with Ctrl on a PC", async () => {
    const run = async (platform: LiveAgentPlatform | undefined) => {
      const r = rig(platform === undefined ? {} : { platform });
      r.typed("zoom in");
      await r.done();
      return r.says().join(" ");
    };
    const pc = await run("windows");
    expect(pc).toContain("View > Zoom In (Ctrl+=)");
    expect(pc).not.toMatch(/\bCmd\b|\bMac\b/);
    // The Mac words are as they were.
    expect(await run(undefined)).toContain("View > Zoom In (Cmd+=)");
  });

  it("sends a chord a PC lacks to the planner instead of the helper", async () => {
    const r = rig({
      platform: "windows",
      observe: () => look(EDGE),
      turns: [reply("press ctrl+c", "done")],
    });
    r.typed("press command c");
    await r.done();
    expect(r.server.turn).toHaveBeenCalledOnce();
    expect(r.acts()).toMatchObject([{ verb: "press", keys: ["ctrl", "c"] }]);
    expect(
      r.acts().some((command) => command.verb === "press" && command.keys.includes("cmd")),
    ).toBe(false);
  });

  it("says a spoken place a PC helper cannot run in PC words", async () => {
    const pc = rig({ platform: "windows", capabilities: ["apps"] });
    pc.typed("put Chrome on the left third");
    await pc.done();
    expect(pc.acts()).toEqual([]);
    expect(pc.says()).toEqual(["This PC cannot place windows yet."]);
    expect(pc.server.turn).not.toHaveBeenCalled();
  });

  it("hands a PC helper the model folder under the server home as a drive path", () => {
    const home = "C:\\Users\\alice\\AppData\\Roaming\\Persi";
    expect(localSpeechModelFolderOn(home, "windows")).toBe(PC_MODEL_FOLDER);
    // The same drive path written with forward slashes or a trailing separator.
    for (const same of [
      "C:/Users/alice/AppData/Roaming/Persi",
      "C:\\Users\\alice\\AppData\\Roaming\\Persi\\",
    ])
      expect(localSpeechModelFolderOn(same, "windows"), same).toBe(PC_MODEL_FOLDER);
    // A home that is no absolute drive path has no folder the Windows hello may carry. It is read
    // as it was given, never resolved against the current folder first.
    for (const home of [
      "\\\\server\\share\\Persi",
      "\\\\?\\C:\\Users\\alice\\Persi",
      "C:persi",
      "persi",
      ".\\persi",
      "..\\persi",
      "C:\\",
      "C:\\Users\\alice\\..\\..\\Windows",
      // The server does not offer the model under this home either (`pcRunsSpeechModel`).
      "C:\\Users\\alice\\..\\shared\\Persi",
      "C:\\Users\\alice/../../Windows",
      "C:\\Users\\alice\\.\\Persi",
      "",
    ])
      expect(localSpeechModelFolderOn(home, "windows"), home).toBeNull();
    // The Mac folder is the one it always was.
    expect(localSpeechModelFolderOn("/Users/alice/.specwithcode")).toBe(
      localSpeechModelFolder("/Users/alice/.specwithcode"),
    );
  });

  it("words a PC's speech fallback without a backup recognizer", () => {
    expect(speechFallbackText("model_missing", true, "windows")).toBe(
      "The local speech model is not downloaded. Type your request instead.",
    );
    expect(speechFallbackText("model_missing")).toBe(
      "The local speech model is not downloaded. Using speech recognition on this Mac.",
    );
    for (const reason of ["model_missing", "model_failed", "no_key", "lost"] as const)
      expect(speechFallbackText(reason, true, "windows")).not.toMatch(/\bMac\b|Speech Recognition/);
  });
});

// Parity row 23: the loop hands its platform to every follow-up reading, so a PC's editor and
// File Explorer windows give their workspace through the loop as they do in the pure functions.
describe("the loop keeps and hands on a PC's follow-up workspace", () => {
  const EDITOR = { name: "Visual Studio Code", bundleId: "code.exe", pid: 99 };
  const PYTHON = {
    id: 11,
    title: "main.py - Python Test - Visual Studio Code",
    frame: { x: 0, y: 40, w: 1280, h: 760 },
  };
  const EXPLORER = { name: "File Explorer", bundleId: "explorer.exe", pid: 31 };
  const EDGE_FRONT = {
    app: { name: "Microsoft Edge", bundleId: "msedge.exe", pid: 7 },
    window: { id: 5, title: "Start - Microsoft Edge", frame: { x: 0, y: 40, w: 1280, h: 760 } },
  };
  const APPS = [
    { bundleId: "code.exe", names: ["Visual Studio Code", "Code"], running: false },
    { bundleId: "msedge.exe", names: ["Microsoft Edge"], running: true },
    { bundleId: "explorer.exe", names: ["File Explorer"], running: true },
  ];

  /** A PC whose front window follows each open; `screen` is what the person has in front. */
  function followRig(
    capabilities: readonly LiveAgentCapability[],
    options: {
      visibleWindows?: readonly number[];
      answers?: Partial<Record<HelperReplyOp, Answer>>;
      turns?: Script[];
    } = {},
  ) {
    const clock = { now: 1_000 };
    const record = new RecentTargets(() => clock.now, "windows");
    let t = 40;
    let screen: { app: typeof EDITOR; window: typeof PYTHON } = EDGE_FRONT;
    const frame = () =>
      look(screen.app, {
        t: ++t,
        obs: `obs-${t}`,
        app: screen.app,
        window: screen.window,
        ...(options.visibleWindows && screen.app === EDITOR
          ? { visibleWindows: options.visibleWindows }
          : {}),
      });
    const r = rig({
      platform: "windows",
      capabilities,
      clock,
      followUp: record,
      home: "C:\\Users\\alice",
      turns: options.turns ?? [reply('say "Opening Chapter 3."', "done")],
      answers: {
        apps: () => ({ generation: 1, apps: APPS }),
        folders: () => ({ folders: [], complete: true }),
        observe: () => frame(),
        facts: () => {
          const { frame: _f, elements: _e, controlsComplete: _c, ...facts } = frame();
          return facts;
        },
        act: (body) => {
          if (body.op !== "act") return { outcome: "done", t: 20 };
          const command = body.command;
          if (command.verb === "open" && command.name === EDITOR.bundleId) {
            screen = { app: EDITOR, window: PYTHON };
            return {
              outcome: "done",
              t: 20,
              opened: { pid: EDITOR.pid, bundleId: EDITOR.bundleId },
            };
          }
          if (command.verb === "openFolder") {
            // The title names another folder: only the opened path can give "Downloads".
            screen = {
              app: EXPLORER,
              window: { ...PYTHON, id: 21, title: "Home - File Explorer" },
            };
            return {
              outcome: "done",
              t: 20,
              opened: { pid: EXPLORER.pid, bundleId: EXPLORER.bundleId },
            };
          }
          return { outcome: "done", t: 20 };
        },
        ...options.answers,
      },
    });
    const ended = (n: number) => vi.waitFor(() => expect(r.rows).toHaveLength(n));
    const show = (app: typeof EDITOR, window: typeof PYTHON) => {
      screen = { app, window };
    };
    return { ...r, record, ended, show };
  }

  it.each([
    ["the quick open", ["apps", "folders", "facts", "waitTarget", "openContext"]],
    ["no quick open", ["apps", "folders", "facts", "waitTarget"]],
  ] as const)(
    "keeps the workspace of the PC editor it opened, with %s, and plans the next request in it",
    async (_, capabilities) => {
      const r = followRig(capabilities);
      r.typed("Open Visual Studio Code");
      await r.ended(1);
      expect(r.acts()).toEqual([{ verb: "open", name: "code.exe" }]);
      expect(r.record.latest()?.target).toMatchObject({
        bundleId: "code.exe",
        windowId: 11,
        workspace: "Python Test",
      });
      r.typed("Open Chapter 3");
      await vi.waitFor(() => expect(r.turnRequests).toHaveLength(1));
      expect(r.turnRequests[0]).toMatchObject({
        task: "Open Chapter 3",
        platform: "windows",
        followUp: { app: "Visual Studio Code", workspace: "Python Test", source: "focus" },
      });
      r.loop.close();
    },
  );

  it("keeps only the last folder name of a backslash path it opened in File Explorer", async () => {
    const r = followRig(["apps", "folders", "facts"]);
    r.typed("open my downloads folder");
    await r.ended(1);
    expect(r.acts()).toEqual([
      { verb: "openFolder", path: "C:\\Users\\alice\\Downloads", app: null },
    ]);
    const target = r.record.latest()?.target;
    expect(target).toMatchObject({
      bundleId: "explorer.exe",
      windowId: 21,
      workspace: "Downloads",
    });
    // Never the path: no drive, no profile name.
    expect(JSON.stringify(target)).not.toMatch(/alice|C:/);
    r.loop.close();
  });

  it("keeps the workspace of the PC editor window a window command brought forward", async () => {
    const r = followRig(["focusFrame", "windowTargets", "showInput"], {
      answers: {
        windowTargets: () => {
          r.show(EDITOR, PYTHON);
          return {
            persi: false,
            reply: false,
            windows: [{ app: EDITOR, windowId: PYTHON.id, more: false }],
          };
        },
        selectWindow: () => ({ selected: true }),
      },
    });
    r.typed("Make the Visual Studio Code window bigger");
    await r.ended(1);
    expect(r.sent.filter((body) => body.op === "selectWindow")).toHaveLength(1);
    expect(r.record.latest()?.target).toMatchObject({
      bundleId: "code.exe",
      windowId: 11,
      workspace: "Python Test",
    });
    r.loop.close();
  });

  it("names the workspace of a cold-launched PC editor once the person picks it", async () => {
    // A cold launch proved the editor before its window showed: app only, no workspace.
    const r = followRig(["apps", "folders", "facts", "waitTarget", "openContext"], {
      visibleWindows: [PYTHON.id],
      turns: [reply("click 600 400", "done")],
    });
    r.record.confirm({
      app: EDITOR.name,
      bundleId: EDITOR.bundleId,
      pid: EDITOR.pid,
      windowId: null,
      workspace: null,
    });
    r.typed("Open Chapter 3");
    await vi.waitFor(() =>
      expect(r.says()).toEqual(["In Microsoft Edge or in Visual Studio Code?"]),
    );
    r.typed("Visual Studio Code");
    await r.ended(2);
    // Brought forward by its Windows id; its one window here names the workspace.
    expect(r.acts()[0]).toEqual({ verb: "open", name: "code.exe" });
    expect(r.turnRequests[0]).toMatchObject({
      task: "Open Chapter 3",
      followUp: { app: "Visual Studio Code", workspace: "Python Test", source: "recent" },
    });
    // The follow-up that succeeded keeps the window with the workspace its title gave.
    expect(r.rows[1]).toMatchObject({ outcome: "done" });
    expect(r.record.latest()?.target).toMatchObject({ windowId: 11, workspace: "Python Test" });
    r.loop.close();
  });

  it("accepts spoken app aliases (VS Code, Edge) when answering a PC follow-up question", async () => {
    const r = followRig(["apps", "folders", "facts", "waitTarget", "openContext"], {
      visibleWindows: [PYTHON.id],
      turns: [reply("click 600 400", "done")],
    });
    r.record.confirm({
      app: EDITOR.name,
      bundleId: EDITOR.bundleId,
      pid: EDITOR.pid,
      windowId: null,
      workspace: null,
    });
    r.typed("Open Chapter 3");
    await vi.waitFor(() =>
      expect(r.says()).toEqual(["In Microsoft Edge or in Visual Studio Code?"]),
    );
    r.typed("VS Code");
    await r.ended(2);
    expect(r.acts()[0]).toEqual({ verb: "open", name: "code.exe" });
    expect(r.turnRequests[0]).toMatchObject({
      task: "Open Chapter 3",
      followUp: { app: "Visual Studio Code", workspace: "Python Test", source: "recent" },
    });
    r.loop.close();

    // Answering with the "Edge" alias picks the front browser without switching to VS Code.
    const edgeRig = followRig(["apps", "folders", "facts", "waitTarget", "openContext"], {
      turns: [reply("click 300 200", "done")],
    });
    edgeRig.record.confirm({
      app: EDITOR.name,
      bundleId: EDITOR.bundleId,
      pid: EDITOR.pid,
      windowId: null,
      workspace: null,
    });
    edgeRig.typed("Open Chapter 3");
    await vi.waitFor(() =>
      expect(edgeRig.says()).toEqual(["In Microsoft Edge or in Visual Studio Code?"]),
    );
    edgeRig.typed("Edge");
    await edgeRig.ended(2);
    expect(edgeRig.acts()).toEqual([{ verb: "click", x: 300, y: 200, button: "left", count: 1 }]);
    expect(edgeRig.turnRequests[0]).toMatchObject({
      task: "Open Chapter 3",
      followUp: { app: "Microsoft Edge", source: "focus" },
    });
    edgeRig.loop.close();
  });

  it("knows the kept PC editor window by its workspace after the editor restarted", async () => {
    const r = followRig(["apps", "folders", "facts", "waitTarget", "openContext"]);
    // The kept window's process is gone: only the workspace in the title can match it.
    r.record.confirm({
      app: EDITOR.name,
      bundleId: EDITOR.bundleId,
      pid: 98,
      windowId: 7,
      workspace: "Python Test",
    });
    r.typed("Open Chapter 3");
    await vi.waitFor(() => expect(r.says()).toEqual(["In Microsoft Edge or in Python Test?"]));
    r.typed("Python Test");
    await vi.waitFor(() => expect(r.turnRequests).toHaveLength(1));
    expect(r.says().join(" ")).not.toMatch(/Bring the/);
    expect(r.turnRequests[0]).toMatchObject({
      task: "Open Chapter 3",
      followUp: { workspace: "Python Test", source: "recent" },
    });
    r.loop.close();
  });
});

// The session -------------------------------------------------------------------------------

const PC = {
  platform: "win32",
  isPackaged: true,
  resourcesPath: "C:\\Program Files\\Persi\\resources",
  rootDir: "C:\\src\\persi",
  liveAgentWindows: true,
} as const;
const MAC = { platform: "darwin", isPackaged: false, rootDir: "/src/persi" } as const;

const config = { version: 1, enabled: true, shortcut: "Control+Alt+Q" } as LiveAgentConfig;

function sessionOn(host: typeof PC | typeof MAC) {
  spawn.mockReset();
  return new LiveAgentSessions({
    host: host as never,
    server: {
      getConfig: async () => ({ ok: true, value: config }),
      status: async () => ({ ok: true, value: { ready: false, reason: "unsupported_os" } }),
    } as never,
    notify: () => undefined,
    record: () => undefined,
    after: () => () => undefined,
  });
}

/** A ready status from this machine's service, read through the desktop's server client. */
const READY = {
  enabled: true,
  ready: true,
  provider: "openai",
  model: "test-model",
  mode: "act",
  decider: "off",
  recipients: ["OpenAI"],
  spentUsd: 0,
  capUsd: 2,
  session: null,
};

function serverOn(platform: LiveAgentPlatform | undefined, build: number | null) {
  return new LiveAgentServer({
    place: async () => ({ httpBaseUrl: new URL("http://127.0.0.1:3773"), proof: "test-proof" }),
    token: async () => "test-token",
    fetch: async () =>
      new Response(JSON.stringify(READY), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ...(platform === undefined ? {} : { platform }),
    windowsBuild: () => build,
  });
}

describe("the session names a PC that is not ready", () => {
  it("answers not_windows_ready for unsupported_os on a PC, and not_macos on a Mac", async () => {
    expect(await sessionOn(PC).start()).toEqual({ ok: false, error: "not_windows_ready" });
    expect(await sessionOn(MAC).start()).toEqual({ ok: false, error: "not_macos" });
    expect(spawn).not.toHaveBeenCalled();
  });

  // Parity row 1: the helper refuses a build before 19041 (exit 3); the status read says why, so
  // setup shows "needs Windows 10 version 2004 or later" and a start refuses as not ready.
  it("reads a PC older than build 19041 as unsupported_os, and leaves a Mac's status alone", async () => {
    expect(LIVE_AGENT_WINDOWS_MIN_BUILD).toBe(19041);
    for (const [build, ready] of [
      [18363, false],
      [19040, false],
      [19041, true],
      [26100, true],
      // Unknown: the helper's own check decides, as it does for every build.
      [null, true],
    ] as const) {
      const status = await serverOn("windows", build).status();
      expect(status, String(build)).toEqual({
        ok: true,
        value: ready ? READY : { ...READY, ready: false, reason: "unsupported_os" },
      });
    }
    // macOS never reads a Windows build, whatever it is given.
    expect(await serverOn(undefined, 19040).status()).toEqual({ ok: true, value: READY });
    expect(await serverOn("macos", 19040).status()).toEqual({ ok: true, value: READY });
  });

  it("refuses a start on a PC whose status reads as an older Windows", async () => {
    const reader = serverOn("windows", 19040);
    spawn.mockReset();
    const sessions = new LiveAgentSessions({
      host: PC as never,
      server: {
        getConfig: async () => ({ ok: true, value: config }),
        status: (signal?: AbortSignal) => reader.status(signal),
      } as never,
      notify: () => undefined,
      record: () => undefined,
      after: () => () => undefined,
    });
    expect(await sessions.start()).toEqual({ ok: false, error: "not_windows_ready" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("takes the build from a Windows release string only", () => {
    expect(windowsBuildOf("10.0.19041")).toBe(19041);
    expect(windowsBuildOf("10.0.26100")).toBe(26100);
    expect(windowsBuildOf("10.0.18363")).toBe(18363);
    expect(windowsBuildOf(" 10.0.22631\n")).toBe(22631);
    for (const release of ["", "10.0", "10.0.x", "10.0.19041.1", "Windows 10", "10.0.-1"])
      expect(windowsBuildOf(release), release).toBeNull();
  });

  it("has a PC form of each speech and permission notice, and the Mac forms are unchanged", () => {
    expect(START_NO_PERMISSION_PC).toBe(
      "Persi Jarvis could not start. Check the access rows in Persi Jarvis, then try again.",
    );
    expect(START_NO_PERMISSION).toContain("Screen Recording");
    expect(speechUnavailableText("helper", true, "PC")).toBe(
      "OpenAI speech needs a newer Persi on this PC. Voice is off for now, so type your request.",
    );
    expect(speechUnavailableText("helper")).toBe(
      "OpenAI speech needs a newer Persi on this Mac. Using speech recognition on this Mac.",
    );
    expect(voiceHelperText("GPT-Live", "Mac")).toBe(LIVE_VOICE_HELPER_TEXT);
    expect(voiceHelperText("ChatGPT voice", "Mac")).toBe(PLAN_VOICE_HELPER_TEXT);
    const pc = [
      START_NO_PERMISSION_PC,
      speechUnavailableText("helper", true, "PC"),
      speechUnavailableText("no_speech_key", false, "PC"),
      voiceHelperText("GPT-Live", "PC"),
      voiceHelperText("ChatGPT voice", "PC"),
    ];
    for (const text of pc) expect(text).not.toMatch(/\bMac\b|Speech Recognition|Studio|\u2014/);
  });
});

// The settings bridge -----------------------------------------------------------------------

function shortcutFake(clash: boolean | undefined) {
  const altGrClash = vi.fn(async () => clash);
  const shortcut = {
    active: () => null,
    onLost: () => () => undefined,
    retained: () => null,
    admits: () => true,
    reserve: () => ({ ok: true, commit: () => true, rollback: () => undefined }),
    sync: () => true,
    release: () => undefined,
    recording: () => false,
    altGrClash,
  } satisfies LiveAgentShortcut;
  return { shortcut, altGrClash };
}

const configServer = {
  getConfig: async () => ({ ok: true, value: config }) as const,
  saveConfig: async () => ({ ok: true, value: config }) as const,
};

describe("the settings bridge says when the talk shortcut clashes with AltGr", () => {
  it("adds altGrClash to a read and a save on Windows", async () => {
    const { shortcut, altGrClash } = shortcutFake(true);
    const bridge = makeLiveAgentSettingsBridge(configServer, shortcut, () => undefined, "win32");
    expect(await bridge.getConfig()).toEqual({ ok: true, value: { ...config, altGrClash: true } });
    expect(await bridge.saveConfig({ shortcut: "Control+Alt+Q" })).toEqual({
      ok: true,
      value: { ...config, altGrClash: true },
    });
    expect(altGrClash).toHaveBeenCalledWith("Control+Alt+Q");
  });

  it("leaves the field out when the check has no answer, and never asks on macOS", async () => {
    const unknown = shortcutFake(undefined);
    const pc = makeLiveAgentSettingsBridge(
      configServer,
      unknown.shortcut,
      () => undefined,
      "win32",
    );
    expect(await pc.getConfig()).toEqual({ ok: true, value: config });
    const mac = shortcutFake(true);
    const bridge = makeLiveAgentSettingsBridge(configServer, mac.shortcut, () => undefined);
    expect(await bridge.getConfig()).toEqual({ ok: true, value: config });
    expect(await bridge.saveConfig({ shortcut: "Control+Alt+Q" })).toEqual({
      ok: true,
      value: config,
    });
    expect(mac.altGrClash).not.toHaveBeenCalled();
  });
});

// The menu ----------------------------------------------------------------------------------

describe("the File menu offers Persi Jarvis where it opens", () => {
  it.each([
    ["darwin", undefined, true],
    ["win32", true, true],
    ["win32", false, false],
    ["linux", true, false],
  ] as const)("on %s with the switch %s: %s", (platform, windows, shown) => {
    expect(
      windows === undefined
        ? liveAgentMenuItemShown(platform)
        : liveAgentMenuItemShown(platform, windows),
    ).toBe(shown);
  });
  // The menu service reads the switch from `DesktopMenuLiveAgentWindows`: liveAgentMenuOnWindows.test.ts.
});
