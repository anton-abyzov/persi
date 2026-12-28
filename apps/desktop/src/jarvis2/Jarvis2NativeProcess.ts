// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Spawns and supervises the isolated persi-jarvis2-control native macOS binary.
/**
 * Isolated macOS native helper process manager for Jarvis 2 (`persi-jarvis2-control`).
 *
 * - Never touches legacy `persi-live-control` or `liveAgent`.
 * - Resolves the packaged binary at `<resourcesPath>/voice/persi-jarvis2-control` in release
 *   builds, or compiles on-demand from `native/jarvis2-control/*.swift` into a dev cache path
 *   when running from a source checkout.
 * - Passes a minimal environment (no app API keys), guards stdin against EPIPE crashes, refuses
 *   to respawn after `stop()`, and notifies exit listeners immediately if the helper crashes.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import {
  Jarvis2NativeEventSchema,
  type Jarvis2NativeEvent,
  type Jarvis2NativeRequest,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Jarvis2HelperPipeTransport } from "./Jarvis2HelperPipe.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const SHUTDOWN_GRACE_MS = 500;
const HELPER_NAME = "persi-jarvis2-control";

/** Matches `MAC_JARVIS2_CONTROL_SOURCES` in `scripts/lib/mac-live-control.ts`. */
export const JARVIS2_SWIFT_SOURCES = [
  "Jarvis2Protocol.swift",
  "Jarvis2Permissions.swift",
  "Jarvis2AppResolver.swift",
  "Jarvis2LayoutSummary.swift",
  "Jarvis2CaptureAndAX.swift",
  "Jarvis2InputAndApps.swift",
  "Jarvis2Takeover.swift",
  "Jarvis2PureChecks.swift",
  "Jarvis2Gestures.swift",
  // Local Parakeet speech: the engine file shared with persi-live-control (empty unless built
  // with -D LIVE_LOCAL_SPEECH), its seams, and the Jarvis 2 session around it.
  "Jarvis2LocalSpeechSeams.swift",
  "../live-control/LiveLocalSpeech.swift",
  "Jarvis2LocalSpeech.swift",
  "Jarvis2VoiceBridge.swift",
  "main.swift",
] as const;

const decodeNativeEvent = Schema.decodeUnknownOption(Jarvis2NativeEventSchema);

export interface Jarvis2NativeBinaryLocations {
  readonly resourcesPath?: string | undefined;
  readonly repoRoot?: string | undefined;
  readonly overridePath?: string | undefined;
}

function isExecutableFile(filePath: string): boolean {
  try {
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function newestMtimeMs(paths: readonly string[]): number {
  let latest = 0;
  for (const p of paths) {
    try {
      const mtime = NodeFS.statSync(p).mtimeMs;
      if (mtime > latest) latest = mtime;
    } catch {
      // ignore missing file
    }
  }
  return latest;
}

function buildMinimalHelperEnv(
  hostEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USER", "TMPDIR", "LANG", "LC_ALL"] as const) {
    const val = hostEnv?.[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Resolves the `persi-jarvis2-control` binary path. In packaged builds, uses the bundled
 * `Resources/voice/persi-jarvis2-control`. In dev checkouts, compiles on demand if missing
 * or stale relative to `native/jarvis2-control/*.swift`.
 */
export async function resolveJarvis2NativeBinary(
  locations: Jarvis2NativeBinaryLocations,
): Promise<string | null> {
  if (locations.overridePath && isExecutableFile(locations.overridePath)) {
    return locations.overridePath;
  }

  if (locations.resourcesPath) {
    const packaged = NodePath.join(locations.resourcesPath, "voice", HELPER_NAME);
    if (isExecutableFile(packaged)) {
      return packaged;
    }
  }

  if (!locations.repoRoot) return null;
  const sourceDir = NodePath.join(locations.repoRoot, "native", "jarvis2-control");
  const sourceFiles = JARVIS2_SWIFT_SOURCES.map((file) => NodePath.join(sourceDir, file));
  if (!sourceFiles.every((file) => NodeFS.existsSync(file))) {
    return null;
  }

  const devOutDir = NodePath.join(locations.repoRoot, "apps", "desktop", "build", "native");
  const devBin = NodePath.join(devOutDir, HELPER_NAME);
  if (isExecutableFile(devBin)) {
    const binMtime = NodeFS.statSync(devBin).mtimeMs;
    if (binMtime >= newestMtimeMs(sourceFiles)) {
      return devBin;
    }
  }

  return await compileDevHelperOnce(devBin, (outPath) =>
    new Promise<void>((resolve, reject) => {
      NodeChildProcess.execFile(
        "xcrun",
        [
          "swiftc",
          "-swift-version",
          "5",
          "-O",
          ...sourceFiles,
          "-framework",
          "AppKit",
          "-framework",
          "ApplicationServices",
          "-framework",
          "AVFoundation",
          "-framework",
          "Speech",
          "-framework",
          "ScreenCaptureKit",
          "-framework",
          "CoreGraphics",
          "-framework",
          "CryptoKit",
          "-o",
          outPath,
        ],
        { timeout: 60_000 },
        (err, _stdout, stderr) => {
          if (err) {
            reject(new Error(`swiftc_build_failed:${stderr || err.message}`));
            return;
          }
          resolve();
        },
      );
    }),
  );
}

const devCompilesInFlight = new Map<string, Promise<string | null>>();

/**
 * Builds the dev helper at most once at a time per output path, into a private temporary file
 * that is renamed over `devBin` only once complete. A concurrent start waits for the same build,
 * and another process never sees, or runs, a half-written binary.
 */
export function compileDevHelperOnce(
  devBin: string,
  compile: (outPath: string) => Promise<void>,
): Promise<string | null> {
  const inFlight = devCompilesInFlight.get(devBin);
  if (inFlight !== undefined) return inFlight;
  const run = (async () => {
    NodeFS.mkdirSync(NodePath.dirname(devBin), { recursive: true });
    const tmpPath = `${devBin}.tmp-${NodeCrypto.randomUUID()}`;
    try {
      await compile(tmpPath);
      if (!isExecutableFile(tmpPath)) return null;
      NodeFS.renameSync(tmpPath, devBin);
    } finally {
      NodeFS.rmSync(tmpPath, { force: true });
    }
    return isExecutableFile(devBin) ? devBin : null;
  })().finally(() => {
    devCompilesInFlight.delete(devBin);
  });
  devCompilesInFlight.set(devBin, run);
  return run;
}

export type Jarvis2NativeEventListener = (event: Jarvis2NativeEvent) => void;
export type Jarvis2NativeExitListener = (code: number | null) => void;

/** Requests that press a key or mouse button inside the helper until it answers. */
const INPUT_HOLDING_OPS: ReadonlySet<Jarvis2NativeRequest["op"]> = new Set<
  Jarvis2NativeRequest["op"]
>(["click", "type_text", "hotkey", "drag", "draw"]);

export class Jarvis2NativeProcess implements Jarvis2HelperPipeTransport {
  private readonly binaryPath: string;
  private readonly minimalEnv: Record<string, string>;
  private shutdownSeq = 0;
  private stopped = false;
  private stopping: Promise<void> | null = null;
  /** Input requests the helper has not answered yet, kept past a timeout until it answers. */
  private readonly unansweredInput = new Set<string>();
  private inputHeldAtExit = false;
  private child: NodeChildProcess.ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<
    string,
    {
      readonly resolve: (event: Jarvis2NativeEvent) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly listeners = new Set<Jarvis2NativeEventListener>();
  private rl: NodeReadline.Interface | null = null;
  private readonly exitListeners = new Set<Jarvis2NativeExitListener>();

  constructor(
    binaryPath: string,
    hostEnv?: Readonly<Record<string, string | undefined>>,
  ) {
    this.binaryPath = binaryPath;
    this.minimalEnv = buildMinimalHelperEnv(hostEnv);
  }

  get running(): boolean {
    return !this.stopped && this.child !== null && !this.child.killed && this.child.exitCode === null;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /**
   * True when the helper ended while an input request (click, keys, drag, draw) was unanswered,
   * so a key or mouse button it pressed may still be down.
   */
  get mayHaveLeftInputHeld(): boolean {
    return this.inputHeldAtExit;
  }

  onEvent(listener: Jarvis2NativeEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onExit(listener: Jarvis2NativeExitListener): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  start(): void {
    if (this.stopped || this.running) return;
    const child = NodeChildProcess.spawn(this.binaryPath, ["--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      ...(Object.keys(this.minimalEnv).length > 0 ? { env: this.minimalEnv } : {}),
    });
    this.child = child;

    // Guard stdin against async EPIPE if helper exits during a write.
    child.stdin.on("error", (err) => {
      this.rejectAllPending(new Error(`jarvis2_helper_stdin_error:${err.message}`));
    });
    child.stderr.on("data", () => {
      // Drain stderr so helper never blocks on pipe buffer.
    });

    const rl = NodeReadline.createInterface({ input: child.stdout });
    this.rl = rl;
    rl.on("line", (line) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      const decoded = decodeNativeEvent(parsed);
      if (Option.isNone(decoded)) return;
      const event = decoded.value;

      if (event.event === "response") {
        this.unansweredInput.delete(event.id);
        const entry = this.pending.get(event.id);
        if (entry !== undefined) {
          this.pending.delete(event.id);
          clearTimeout(entry.timer);
          entry.resolve(event);
          return;
        }
      }

      // A stopped helper still answers its shutdown request, but its late events must not reach
      // the session that replaced it.
      if (this.stopped) return;
      for (const listener of Array.from(this.listeners)) {
        try {
          listener(event);
        } catch {
          // Never let a listener failure disrupt IPC processing.
        }
      }
    });

    // Exit listeners hear once per child: a spawn failure emits only "error", a crash "exit",
    // and some failures emit both.
    let ended = false;
    const endChild = (code: number | null, err: Error) => {
      if (ended) return;
      ended = true;
      if (this.child === child) {
        this.child = null;
      }
      if (this.unansweredInput.size > 0) this.inputHeldAtExit = true;
      this.unansweredInput.clear();
      this.rejectAllPending(err);
      for (const listener of Array.from(this.exitListeners)) {
        try {
          listener(code);
        } catch {
          // ignore
        }
      }
    };

    child.on("exit", (code) => {
      endChild(code, new Error(`jarvis2_helper_exited:${code ?? "signal"}`));
    });

    child.on("error", (err) => {
      // A failed kill or write leaves a live child: only a child that is gone has ended.
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        this.rejectAllPending(err);
        return;
      }
      endChild(child.exitCode, err);
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  async send(
    request: Jarvis2NativeRequest,
    options?: { readonly timeoutMs?: number },
  ): Promise<Jarvis2NativeEvent> {
    if (this.stopped) {
      return {
        event: "response",
        id: request.id,
        ok: false,
        detail: "native_helper_stopped",
      };
    }
    if (!this.running) {
      return {
        event: "response",
        id: request.id,
        ok: false,
        detail: "native_helper_not_running",
      };
    }
    const child = this.child;
    if (!child || child.stdin.destroyed) {
      return {
        event: "response",
        id: request.id,
        ok: false,
        detail: "native_helper_unavailable",
      };
    }

    // An id still waiting would have its answer delivered to the wrong caller.
    if (this.pending.has(request.id)) {
      return {
        event: "response",
        id: request.id,
        ok: false,
        detail: "native_helper_duplicate_request_id",
      };
    }

    const timeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS;
    return await new Promise<Jarvis2NativeEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.get(request.id) === entry) this.pending.delete(request.id);
        reject(new Error(`jarvis2_helper_timeout:${request.op}`));
      }, timeoutMs);
      const entry = { resolve, reject, timer };

      this.pending.set(request.id, entry);
      if (INPUT_HOLDING_OPS.has(request.op)) this.unansweredInput.add(request.id);
      try {
        child.stdin.write(`${JSON.stringify(request)}\n`);
      } catch (err) {
        this.pending.delete(request.id);
        this.unansweredInput.delete(request.id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Concurrent calls share one shutdown, so a second stop never kills early or returns early. */
  stop(): Promise<void> {
    this.stopped = true;
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  private async shutdown(): Promise<void> {
    const child = this.child;
    if (!child) {
      this.rl?.close();
      this.listeners.clear();
      return;
    }
    try {
      if (!child.killed && child.exitCode === null && !child.stdin.destroyed) {
        const req: Jarvis2NativeRequest = { id: `shutdown-${++this.shutdownSeq}`, op: "shutdown" };
        await Promise.race([
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, SHUTDOWN_GRACE_MS);
            this.pending.set(req.id, {
              resolve: () => {
                clearTimeout(timer);
                resolve();
              },
              reject: () => {
                clearTimeout(timer);
                resolve();
              },
              timer,
            });
            try {
              child.stdin.write(`${JSON.stringify(req)}\n`);
            } catch {
              this.pending.delete(req.id);
              clearTimeout(timer);
              resolve();
            }
          }),
          new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS)),
        ]);
      }
    } catch {
      // Best-effort graceful shutdown.
    }
    const alive = () => child.exitCode === null && child.signalCode === null;
    if (this.child === child && alive()) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      if (alive()) {
        child.kill("SIGKILL");
      }
    }
    this.child = null;
    this.rl?.close();
    this.rl = null;
    this.listeners.clear();
    this.rejectAllPending(new Error("jarvis2_helper_stopped"));
  }
}
