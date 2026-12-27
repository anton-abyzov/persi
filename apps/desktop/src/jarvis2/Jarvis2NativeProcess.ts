// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Spawns and supervises the isolated persi-jarvis2-control native macOS binary.
/**
 * Isolated macOS native helper process manager for Jarvis 2 (`persi-jarvis2-control`).
 *
 * - Never touches legacy `persi-live-control` or `liveAgent`.
 * - Resolves the packaged binary at `<resourcesPath>/voice/persi-jarvis2-control` in release
 *   builds, or compiles on-demand from `native/jarvis2-control/*.swift` into a dev cache path
 *   when running from a source checkout.
 * - Speaks strictly bounded JSONL over stdin/stdout with request-ID correlation and unsolicited
 *   event dispatch (`takeover`, `transcript`, `speech_done`).
 */
import * as NodeChildProcess from "node:child_process";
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
const SWIFT_SOURCES = [
  "Jarvis2LayoutSummary.swift",
  "Jarvis2Protocol.swift",
  "Jarvis2Permissions.swift",
  "Jarvis2CaptureAndAX.swift",
  "Jarvis2InputAndApps.swift",
  "Jarvis2Takeover.swift",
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
  const sourceFiles = SWIFT_SOURCES.map((file) => NodePath.join(sourceDir, file));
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

  NodeFS.mkdirSync(devOutDir, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    NodeChildProcess.execFile(
      "xcrun",
      [
        "swiftc",
        "-O",
        "-parse-as-library",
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
        devBin,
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
  });

  return isExecutableFile(devBin) ? devBin : null;
}

export type Jarvis2NativeEventListener = (event: Jarvis2NativeEvent) => void;

export class Jarvis2NativeProcess implements Jarvis2HelperPipeTransport {
  private readonly binaryPath: string;
  private shutdownSeq = 0;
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

  constructor(binaryPath: string) {
    this.binaryPath = binaryPath;
  }

  get running(): boolean {
    return this.child !== null && !this.child.killed && this.child.exitCode === null;
  }

  onEvent(listener: Jarvis2NativeEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.running) return;
    const child = NodeChildProcess.spawn(this.binaryPath, ["--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    const rl = NodeReadline.createInterface({ input: child.stdout });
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
        const entry = this.pending.get(event.id);
        if (entry !== undefined) {
          this.pending.delete(event.id);
          clearTimeout(entry.timer);
          entry.resolve(event);
          return;
        }
      }

      for (const listener of Array.from(this.listeners)) {
        try {
          listener(event);
        } catch {
          // Never let a listener failure disrupt IPC processing.
        }
      }
    });

    child.on("exit", (code) => {
      this.child = null;
      const err = new Error(`jarvis2_helper_exited:${code ?? "signal"}`);
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(err);
      }
    });

    child.on("error", (err) => {
      this.child = null;
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(err);
      }
    });
  }

  async send(request: Jarvis2NativeRequest): Promise<Jarvis2NativeEvent> {
    if (!this.running) {
      this.start();
    }
    const child = this.child;
    if (!child) {
      return {
        event: "response",
        id: request.id,
        ok: false,
        detail: "native_helper_unavailable",
      };
    }

    return await new Promise<Jarvis2NativeEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(request.id);
        reject(new Error(`jarvis2_helper_timeout:${request.op}`));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(request.id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify(request)}\n`);
      } catch (err) {
        this.pending.delete(request.id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      await Promise.race([
        this.send({ id: `shutdown-${++this.shutdownSeq}`, op: "shutdown" }),
        new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS)),
      ]);
    } catch {
      // Best-effort graceful shutdown.
    }
    if (this.child === child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    }
    this.child = null;
  }
}
