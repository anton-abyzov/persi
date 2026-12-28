// @effect-diagnostics nodeBuiltinImport:off -- Own the native helper's stdin and keep its lifetime outside renderer IPC.
// @effect-diagnostics globalTimers:off -- Electron must terminate a hung native child even during Effect runtime shutdown.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as Electron from "electron";

import {
  MAC_LIVE_CONTROL_NAME,
  MAC_LIVE_CONTROL_SOURCES,
  MAC_LOCAL_SPEECH_CPU,
  MAC_LOCAL_SPEECH_STAGE_DIRECTORY,
  MAC_LOCAL_SPEECH_STAMP_NAME,
  macLocalSpeechBuildEnabled,
  macLocalSpeechFlags,
} from "../../../../scripts/lib/mac-live-control.ts";
import { readStagedMacLocalSpeech } from "../../../../scripts/lib/mac-local-speech.ts";
import {
  isWindowsLiveControlArch,
  WINDOWS_LIVE_CONTROL_NAME,
  WINDOWS_LIVE_CONTROL_RESOURCE_DIRECTORY,
  WINDOWS_LIVE_CONTROL_TARGETS,
} from "../../../../scripts/lib/windows-live-control.ts";
import {
  LIVE_AGENT_LOCAL_SPEECH,
  LIVE_AGENT_WINDOWS,
  liveAgentAvailableOn,
  type LiveAgentStartRefusal,
} from "@specweave-studio/shared/liveAgent/protocol";
import { LIVE_AGENT_NAME } from "@specweave-studio/shared/liveAgent/names";

import type { DesktopEnvironment } from "../app/DesktopEnvironment.ts";
import { isDesktopOffscreenTest } from "../electron/DesktopOffscreen.ts";
import { screenControlled } from "../screenShare/screenControl.logic.ts";
import { VIEWS_CLOSE_WITHIN_MS, screenViewing } from "../screenShare/screenViewing.logic.ts";
import { askHeldRelease } from "./heldInputWarning.ts";
import { HELD_WARNING, liveControlGate } from "./liveControlGate.ts";
import { attachSelectionPipe, type SelectControl } from "./LiveSelectionPipe.ts";

type Host = Pick<
  DesktopEnvironment["Service"],
  "platform" | "isPackaged" | "resourcesPath" | "rootDir"
> & {
  /**
   * The Windows build switch, for tests only: left out, `LIVE_AGENT_WINDOWS` decides. The app
   * never sets it, so a Windows build opens Persi Jarvis only when the constant is on.
   */
  readonly liveAgentWindows?: boolean;
};

/** Whether Persi Jarvis opens on this machine: always on macOS, on Windows only with the switch. */
export function liveAgentOpensOn(host: {
  readonly platform: string;
  readonly liveAgentWindows?: boolean;
}): boolean {
  return liveAgentAvailableOn(host.platform, host.liveAgentWindows ?? LIVE_AGENT_WINDOWS);
}

/**
 * The Windows helper's file name, in `resources/jarvis/` of a packaged app. One copy, with the
 * folder and the cargo targets, in scripts/lib/windows-live-control.ts, which stages it.
 */
export { WINDOWS_LIVE_CONTROL_NAME };

/**
 * Names a built Windows helper for tests and development, in an unpackaged app only. A release
 * runs the helper it ships and never reads this.
 */
export const WINDOWS_LIVE_CONTROL_ENV = "PERSI_JARVIS_WINDOWS_HELPER";

/**
 * The Windows helper, found only while the switch is on: the packaged one, else the override,
 * else the release build of `native/live-control-windows` for this CPU. A development checkout
 * builds it with cargo itself; nothing here compiles. Null when there is none.
 */
export function windowsHelperPath(
  host: Pick<Host, "platform" | "isPackaged" | "resourcesPath" | "rootDir" | "liveAgentWindows">,
  env: Readonly<Record<string, string | undefined>> = process.env,
  // oxlint-disable-next-line studio/no-global-process-runtime -- Electron main outside Effect, as `developmentHelper`; tests pass the CPU.
  arch: string = process.arch,
): string | null {
  if (host.platform !== "win32" || !liveAgentOpensOn(host)) return null;
  if (host.isPackaged)
    return NodePath.win32.join(
      host.resourcesPath,
      WINDOWS_LIVE_CONTROL_RESOURCE_DIRECTORY,
      WINDOWS_LIVE_CONTROL_NAME,
    );
  const override = env[WINDOWS_LIVE_CONTROL_ENV];
  if (override !== undefined)
    return NodePath.win32.isAbsolute(override) && /\.exe$/i.test(override) ? override : null;
  if (!isWindowsLiveControlArch(arch)) return null;
  const target = WINDOWS_LIVE_CONTROL_TARGETS[arch];
  return NodePath.win32.join(
    host.rootDir,
    "native",
    "live-control-windows",
    "target",
    target,
    "release",
    WINDOWS_LIVE_CONTROL_NAME,
  );
}

/**
 * The session and the one-shot app picker must run the same signed helper. A release returns
 * the path synchronously so opening a session adds no await before spawn.
 */
export function liveControlHelperPath(host: Host, signal: AbortSignal): string | Promise<string> {
  if (host.platform === "win32") {
    const helper = windowsHelperPath(host);
    return helper ?? Promise.reject(new Error("No Persi Jarvis helper on this PC."));
  }
  return host.isPackaged
    ? NodePath.join(host.resourcesPath, "voice", MAC_LIVE_CONTROL_NAME)
    : developmentHelper(host.rootDir, signal);
}

/** The helper's one-line `--agent-apps` listing. No shell, no renderer arguments. */
export function listAgentApps(helper: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      helper,
      ["--agent-apps"],
      { signal, timeout: 3000, maxBuffer: 256 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    );
  });
}

// Only an unpackaged checkout needs a compiler. Never fall back to checkout code in a release.
// On Apple silicon, while the feature is on or PERSI_LOCAL_SPEECH_BUILD=1, a library staged by
// `node scripts/stage-mac-local-speech.ts` adds the local speech engine. That build has its
// own folder, so staging or removing the library rebuilds. Otherwise the staged library is
// never read and the helper builds as without it.
async function developmentHelper(
  root: string,
  signal: AbortSignal,
  arch: string = process.arch,
): Promise<string> {
  const enabled = macLocalSpeechBuildEnabled(LIVE_AGENT_LOCAL_SPEECH);
  const staged =
    enabled && arch === MAC_LOCAL_SPEECH_CPU
      ? await readStagedMacLocalSpeech(NodePath.join(root, MAC_LOCAL_SPEECH_STAGE_DIRECTORY))
      : null;
  const native = NodePath.join(root, "apps/desktop/build/native");
  const directory = staged ? NodePath.join(native, "local-speech") : native;
  const executable = NodePath.join(directory, MAC_LIVE_CONTROL_NAME);
  const sources = MAC_LIVE_CONTROL_SOURCES.map((file) => NodePath.join(root, file));
  const extra = staged
    ? macLocalSpeechFlags({
        enabled,
        target: `${MAC_LOCAL_SPEECH_CPU}-apple-macos`,
        header: staged.header,
        libraries: staged.libraries,
      })
    : [];
  const built = await NodeFSP.stat(executable).catch(() => null);
  const inputs = await Promise.all(
    [
      ...sources,
      ...(staged ? [NodePath.join(staged.directory, MAC_LOCAL_SPEECH_STAMP_NAME)] : []),
    ].map((source) => NodeFSP.stat(source)),
  );
  if (built && inputs.every((source) => source.mtimeMs <= built.mtimeMs)) return executable;
  await NodeFSP.mkdir(directory, { recursive: true });
  // An aborted compile must never become the cached executable.
  const staging = await NodeFSP.mkdtemp(NodePath.join(directory, "live-build-"));
  const output = NodePath.join(staging, MAC_LIVE_CONTROL_NAME);
  try {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      NodeChildProcess.execFile(
        "/usr/bin/xcrun",
        ["--sdk", "macosx", "swiftc", "-swift-version", "5", ...extra, "-o", output, ...sources],
        { timeout: 180_000, signal },
        (error) => (error ? reject(error) : resolve()),
      );
    });
    signal.throwIfAborted();
    await NodeFSP.rename(output, executable);
  } finally {
    await NodeFSP.rm(staging, { recursive: true, force: true });
  }
  return executable;
}

function unavailable(): string | null {
  let state: string;
  try {
    state = Electron.powerMonitor.getSystemIdleState(1);
  } catch {
    return "Couldn’t verify that this Mac is unlocked. Try again.";
  }
  if (state !== "active" && state !== "idle") return "Unlock this Mac and try again.";
  if (screenControlled.active || screenViewing.onScreen)
    return "End remote screen control or viewing first.";
  return null;
}

/**
 * The same checks for Ask Persi, as a reason the settings page and the menu can name. A view still
 * closing for another start counts as shown, except to the start that has just waited for it (2034).
 * Jarvis 2 runs the same checks before it starts or runs a turn.
 */
export function agentUnavailable(closing = screenViewing.closing): LiveAgentStartRefusal | null {
  let state: string;
  try {
    state = Electron.powerMonitor.getSystemIdleState(1);
  } catch {
    return "locked";
  }
  if (state !== "active" && state !== "idle") return "locked";
  if (screenControlled.active) return "remote_control";
  if (liveControlGate.viewing) return "remote_view";
  if (screenViewing.active() || closing) return "showing_remote";
  return null;
}

export const viewsClosedNotice = (machine: "Mac" | "PC") =>
  `${LIVE_AGENT_NAME} closed the view of another machine's screen, so it can see this ${machine}.`;

const failed = "Couldn’t open Live Control. Check your Persi installation and try again.";
const agentFailed = `Couldn’t open ${LIVE_AGENT_NAME}. Check your Persi installation and try again.`;

/**
 * Lets the helper cancel its work and release its input before stdin closes. An Accessibility
 * action in flight may take 1 s to end, so the wait covers it (M-07); stdin EOF releases too.
 */
export const AGENT_RELEASE_WAIT_MS = 1_200;

/**
 * Time from SIGTERM to SIGKILL in agent mode. The helper first stops its screen capture, which
 * takes up to 1.5 s (`CaptureExit.budget`). Killed before that, macOS can keep the capture
 * running without it. On Windows it is the time from stdin EOF to the kill.
 */
export const AGENT_EXIT_DRAIN_MS = 2_000;

/** Called only by the File menu. Stdin never carries input or commands. */
export async function openLiveControl(
  host: Host,
  notify: (reason: string) => void,
  ask?: SelectControl,
  askProject?: () => void,
): Promise<void> {
  return openOverlay(host, notify, { kind: "controls", ask, askProject });
}

interface CallDisplay {
  signal: AbortSignal;
  attach: (socket: NodeStream.Duplex) => void;
  closed: () => void;
}

export function openCallDisplay(host: Host, display: CallDisplay) {
  return openOverlay(host, display.closed, { kind: "display", ...display });
}

/** Ask Persi: one helper in agent mode, its fd 3 a duplex socket for the versioned protocol. */
export interface AgentOverlay {
  /**
   * Aborting it stops the helper: release first, then end stdin, SIGTERM and SIGKILL. On Windows
   * there is no SIGTERM: after stdin ends the helper gets `AGENT_EXIT_DRAIN_MS` to exit.
   */
  signal: AbortSignal;
  /** The fd 3 socket, once, right after spawn. */
  attach: (socket: NodeStream.Duplex) => void;
  /** Asks the helper to cancel and release its keys and buttons; waited on for `AGENT_RELEASE_WAIT_MS`. */
  release: () => Promise<void>;
  /** Start was refused before the helper ran. `closed` follows only when the gate was taken. */
  refused: (reason: LiveAgentStartRefusal) => void;
  /** The helper exited and the gate is free again. */
  closed: () => void;
  /** A plain reason for a failure after the gate was taken; `confirmation` for good news. */
  notify: (reason: string, confirmation?: boolean) => void;
  /**
   * Read once the helper exited: what may still be held (`key:<code>`, `button:<name>`; empty
   * when unknown), or null when every key and button is known released. Non-null keeps control
   * blocked after the gate is given back, until the person here acknowledges the warning (H3).
   */
  mayBeHeld?: () => readonly string[] | null;
  /** A settings permission check, not the person starting a session: it never shows the prompt. */
  probe?: boolean;
}

export function openAgentOverlay(host: Host, agent: AgentOverlay) {
  return openOverlay(host, agent.notify, { kind: "agent", ...agent });
}

async function openOverlay(
  host: Host,
  notify: (reason: string) => void,
  mode:
    | { kind: "controls"; ask: SelectControl | undefined; askProject: (() => void) | undefined }
    | ({ kind: "display" } & CallDisplay)
    | ({ kind: "agent" } & AgentOverlay),
): Promise<void> {
  const display = mode.kind === "display" ? mode : undefined;
  const agent = mode.kind === "agent" ? mode : undefined;
  const owner = display ?? agent;
  const ask = mode.kind === "controls" ? mode.ask : undefined;
  if (agent) {
    // On Windows only with the build switch; with it off Windows answers as it always did.
    if (!liveAgentOpensOn(host) || isDesktopOffscreenTest()) return agent.refused("not_macos");
    if (agent.signal.aborted) return agent.closed();
    let reason = agentUnavailable();
    // 2034: the person asked for Jarvis on this Mac while this app shows another machine. The view
    // gives way instead of sending them to find its window; a settings probe never closes it, and
    // neither does a start the gate would refuse anyway.
    let viewsClosed = false;
    if (reason === "showing_remote" && agent.probe !== true && liveControlGate.admitsAgent()) {
      viewsClosed = await screenViewing.closeAll(VIEWS_CLOSE_WITHIN_MS);
      if (agent.signal.aborted) return agent.closed();
      // Not in time: refused even when the last view went away since.
      if (!viewsClosed) return agent.refused("showing_remote");
      reason = agentUnavailable(false);
    }
    if (reason) return agent.refused(reason);
    // A key the last session may have left down (H3): every start only reads the record. A
    // person's start shows the warning prompt; only its release answer lifts the record.
    if (liveControlGate.releasePending) {
      if (!agent.probe) {
        agent.notify(HELD_WARNING);
        void askHeldRelease();
      }
      return agent.refused("gate_busy");
    }
    // Synchronous with the checks above: no viewer or controller can slip in between.
    if (!liveControlGate.begin("agent")) return agent.refused(liveControlGate.agentBlocker);
    // A confirmation: the copy an app window shows goes away by itself.
    if (viewsClosed)
      agent.notify(viewsClosedNotice(host.platform === "win32" ? "PC" : "Mac"), true);
  } else {
    if (host.platform !== "darwin" || isDesktopOffscreenTest() || display?.signal.aborted) {
      display?.closed();
      return;
    }
    const blocked = unavailable();
    if (blocked) return notify(blocked);
    // H3: read-only here too. A project call is refused without a prompt; Live Control, which
    // the person opened from the menu, also shows the warning prompt.
    if (liveControlGate.releasePending) {
      if (!display) void askHeldRelease();
      return notify(HELD_WARNING);
    }
    if (!liveControlGate.begin(mode.kind)) {
      if (liveControlGate.displayingCall)
        return notify("End the project call before opening Live Control.");
      if (liveControlGate.agentRunning)
        return notify(`Stop ${LIVE_AGENT_NAME} before opening Live Control.`);
      if (liveControlGate.jarvis2Running)
        return notify("Stop Persi Jarvis (new) before opening Live Control.");
      return notify(
        liveControlGate.active
          ? "Live Control is already open."
          : "Wait for computer control to finish and try again.",
      );
    }
  }

  let stopped = false;
  const build = new AbortController();
  let forceExit: ReturnType<typeof setTimeout> | undefined;
  let releaseWait: ReturnType<typeof setTimeout> | undefined;
  let child: NodeChildProcess.ChildProcess | undefined;
  let detach: (() => void) | undefined;
  // Only the agent opens on Windows, and only past the switch above.
  const windows = agent !== undefined && host.platform === "win32";
  const terminate = () => {
    clearTimeout(releaseWait);
    child?.stdin?.end();
    const process = child;
    if (!process?.pid || process.exitCode !== null || process.signalCode !== null) return;
    if (windows) {
      // Node's SIGTERM is TerminateProcess on Windows: it would skip the helper's own release,
      // capture stop and exit. The cancel already ran; stdin EOF is the helper's stop, so wait
      // for it to exit and kill only after the drain. A kill leaves `releasePending` as the guard.
      forceExit = setTimeout(() => {
        if (process.exitCode === null && process.signalCode === null) process.kill("SIGKILL");
      }, AGENT_EXIT_DRAIN_MS);
      return;
    }
    // Cover a helper stuck during startup before the pipe reader exists.
    forceExit = setTimeout(
      () => {
        if (process.exitCode === null && process.signalCode === null) process.kill("SIGKILL");
      },
      agent ? AGENT_EXIT_DRAIN_MS : 1_000,
    );
    process.kill("SIGTERM");
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    detach?.();
    build.abort();
    const running = child;
    if (!agent || !running?.pid || running.exitCode !== null || running.signalCode !== null)
      return terminate();
    // The helper cancels, releases every key and button it pressed and says so. A slow or
    // silent helper gets `AGENT_RELEASE_WAIT_MS`; its own stdin EOF latch releases them too.
    let ended = false;
    const next = () => {
      if (ended) return;
      ended = true;
      terminate();
    };
    releaseWait = setTimeout(next, AGENT_RELEASE_WAIT_MS);
    agent.release().then(next, next);
  };
  const release = () => {
    detach?.();
    clearTimeout(forceExit);
    clearTimeout(releaseWait);
    Electron.powerMonitor.removeListener("lock-screen", stop);
    Electron.powerMonitor.removeListener("suspend", stop);
    Electron.powerMonitor.removeListener("user-did-resign-active", stop);
    Electron.app.removeListener("before-quit", stop);
    liveControlGate.end(agent?.mayBeHeld?.() ?? null);
    owner?.signal.removeEventListener("abort", stop);
    owner?.closed();
  };
  owner?.signal.addEventListener("abort", stop, { once: true });
  Electron.powerMonitor.on("lock-screen", stop);
  Electron.powerMonitor.on("suspend", stop);
  Electron.powerMonitor.on("user-did-resign-active", stop);
  Electron.app.on("before-quit", stop);
  try {
    const helper = liveControlHelperPath(host, build.signal);
    const path = typeof helper === "string" ? helper : await helper;
    // A development compile can span a lock, user switch or new remote view.
    if (agent) {
      const reason = agentUnavailable();
      if (stopped || reason) {
        if (!stopped && reason) agent.refused(reason);
        release();
        return;
      }
    } else {
      const reason = unavailable();
      if (stopped || reason) {
        release();
        if (!stopped && reason) notify(reason);
        return;
      }
    }
    child = windows
      ? // Windows: stdin stays the liveness pipe and the helper also watches this process, so a
        // main process that dies without closing stdin still stops it. No HOME or TMPDIR there.
        NodeChildProcess.spawn(path, ["--agent", "--parent-pid", String(process.pid)], {
          stdio: ["pipe", "ignore", "ignore", "pipe"],
          env: {
            LANG: process.env.LANG,
            PERSI_AGENT_PIPE: "3",
            SystemRoot: process.env.SystemRoot,
            LOCALAPPDATA: process.env.LOCALAPPDATA,
          },
        })
      : NodeChildProcess.spawn(path, display ? ["--project-call"] : agent ? ["--agent"] : [], {
          stdio: display
            ? ["pipe", "ignore", "ignore", "ignore", "pipe"]
            : ["pipe", "ignore", "ignore", ask || agent ? "pipe" : "ignore"],
          env: {
            HOME: process.env.HOME,
            TMPDIR: process.env.TMPDIR,
            LANG: process.env.LANG,
            ...(ask ? { PERSI_SELECTION_PIPE: "3" } : {}),
            ...(agent ? { PERSI_AGENT_PIPE: "3" } : {}),
          },
        });
    // Node can report a failed spawn with no stdin stream.
    child.stdin?.on("error", stop);
    child.on("error", () => {
      if (!stopped) notify(agent ? agentFailed : failed);
      stop();
    });
    // Even after EOF or a spawn error, Node reports close last. Releasing on the
    // stop request would let a new controller in before the old process exits.
    child.once("close", (code) => {
      release();
      if (mode.kind === "controls" && code === 42 && !stopped && mode.askProject) mode.askProject();
      else if (code !== 0 && !stopped && !display) notify(agent ? agentFailed : failed);
    });
    if (agent) {
      const channel = child.stdio?.[3];
      if (!(channel instanceof NodeStream.Duplex)) return stop();
      agent.attach(channel);
      return;
    }
    if (display) {
      const status = child.stdio?.[4];
      if (!(status instanceof NodeStream.Duplex)) return stop();
      status.on("error", stop);
      status.on("end", stop);
      display.attach(status);
      return;
    }
    const channel = child.stdio?.[3];
    if (ask && channel instanceof NodeStream.Duplex) detach = attachSelectionPipe(channel, ask);
  } catch {
    release();
    if (!stopped) notify(agent ? agentFailed : failed);
  }
}
