// @effect-diagnostics nodeBuiltinImport:off - shared by the Effect release build and its plain tests.
/**
 * Persi Jarvis on Windows (increment 1954): what a Windows build stages for the helper, and the
 * pinned sherpa-onnx libraries that sit next to it in `resources/jarvis/`.
 *
 * Nothing is staged unless the build switch `LIVE_AGENT_WINDOWS` is on or the build sets
 * `STUDIO_JARVIS_WINDOWS_HELPER=1`. While both are off a Windows installer ships no helper and the
 * payload check requires that it is absent.
 *
 * The two libraries come from the sherpa-onnx v2.0.4 release, the same tag the macOS helper
 * links. The archive and each library are pinned by SHA-256: the archive is checked before it is
 * unpacked, each library before it is staged, and a mismatch fails the build.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * The helper's file name. A copy of `WINDOWS_LIVE_CONTROL_NAME` in
 * apps/desktop/src/window/LiveControl.ts, which finds it at `resources/jarvis/`: keep both equal.
 */
export const WINDOWS_LIVE_CONTROL_NAME = "persi-live-control.exe";

/** The packaged folder below `resources/`; LiveControl.ts reads the helper from there. */
export const WINDOWS_LIVE_CONTROL_RESOURCE_DIRECTORY = "jarvis";

export const WINDOWS_LIVE_CONTROL_MANIFEST = "native/live-control-windows/Cargo.toml";

/** A build sets this to "1" to stage the helper while the switch is off. */
export const WINDOWS_LIVE_CONTROL_HELPER_ENV = "STUDIO_JARVIS_WINDOWS_HELPER";

/** Set to "true" when CI restored the release build from its cache; cargo is then skipped. */
export const WINDOWS_LIVE_CONTROL_REUSE_ENV = "STUDIO_DESKTOP_REUSE_LIVE_CONTROL_WINDOWS";

export type WindowsLiveControlArch = "x64" | "arm64";

/**
 * Cargo targets per CPU. A copy of `WINDOWS_CARGO_TARGETS` in apps/desktop/src/window/LiveControl.ts
 * (development builds run the release build from these folders): keep both equal.
 */
export const WINDOWS_LIVE_CONTROL_TARGETS: Readonly<Record<WindowsLiveControlArch, string>> = {
  x64: "x86_64-pc-windows-msvc",
  arm64: "aarch64-pc-windows-msvc",
};

export function isWindowsLiveControlArch(arch: string): arch is WindowsLiveControlArch {
  return arch === "x64" || arch === "arm64";
}

/** The libraries staged next to the helper. The C++ API, import libraries and tools stay out. */
export const WINDOWS_LOCAL_SPEECH_LIBRARIES = ["sherpa-onnx-c-api.dll", "onnxruntime.dll"] as const;
export type WindowsLocalSpeechLibrary = (typeof WINDOWS_LOCAL_SPEECH_LIBRARIES)[number];

/** Every file of `resources/jarvis/` when the helper is staged, and nothing else. */
export const WINDOWS_LIVE_CONTROL_FILES = [
  WINDOWS_LIVE_CONTROL_NAME,
  ...WINDOWS_LOCAL_SPEECH_LIBRARIES,
] as const;

/**
 * electron-builder's `win.signExts`: it signs only `.exe` files unless told otherwise, and
 * matches these by suffix. Exact names keep Persi's signature off Electron's own DLLs.
 */
export const WINDOWS_LIVE_CONTROL_SIGN_EXTS: ReadonlyArray<string> = [
  ...WINDOWS_LOCAL_SPEECH_LIBRARIES,
];

/** Where staged libraries are kept between builds (git-ignored), one folder per CPU. */
export const WINDOWS_LOCAL_SPEECH_CACHE_DIRECTORY = "apps/desktop/build/sherpa-onnx-windows";
/** Written last into a cache folder, so a folder without it is incomplete. */
export const WINDOWS_LOCAL_SPEECH_STAMP_NAME = ".staged.json";

export interface WindowsLocalSpeechPin {
  readonly version: string;
  readonly archiveUrl: string;
  readonly archiveSha256: string;
  readonly archiveBytes: number;
  /** The archive unpacks to this folder, holding lib/. */
  readonly archiveRoot: string;
  readonly libraries: Readonly<Record<WindowsLocalSpeechLibrary, string>>;
}

/**
 * The shared, statically linked CRT (MT) Release builds without text to speech, `-lib` archives
 * only. Digests from the release API, its checksum.txt and a local hash of each download; the
 * library digests from the unpacked archives. Bump the archive, the header pin in
 * mac-live-control.ts and the helper's Rust structs together.
 */
export const WINDOWS_LOCAL_SPEECH_PINS: Readonly<
  Record<WindowsLiveControlArch, WindowsLocalSpeechPin>
> = {
  x64: {
    version: "v2.0.4",
    archiveUrl:
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-no-tts-lib.tar.bz2",
    archiveSha256: "cb82aa455d4058ab68b64ba0db79f35aabc407c93b679608116555ea1b6a18ae",
    archiveBytes: 8_477_986,
    archiveRoot: "sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-no-tts-lib",
    libraries: {
      "sherpa-onnx-c-api.dll": "7040c4df0b2ef8aceed05e63e5ed97fc23377122b84a6b86798695f879dac57e",
      "onnxruntime.dll": "7f66f939a881baf4f46a2216496798edf4a1429878b646d12674aa62f27d8a25",
    },
  },
  arm64: {
    version: "v2.0.4",
    archiveUrl:
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-v2.0.4-win-arm64-shared-MT-Release-no-tts-lib.tar.bz2",
    archiveSha256: "e8a8f3968e0dc932a952adb926025eaad4c750f1c92505ff34f0c87af3a92133",
    archiveBytes: 8_009_854,
    archiveRoot: "sherpa-onnx-v2.0.4-win-arm64-shared-MT-Release-no-tts-lib",
    libraries: {
      "sherpa-onnx-c-api.dll": "ca9e7546596a632e7a7f87f021db08a36bfcd015cf0a368117d2024e225b1c67",
      "onnxruntime.dll": "968d081836cad9af537105f59e34d4997bca2ce6d78ff39d3e47660620e8a642",
    },
  },
};

/**
 * Whether a build stages the helper. `liveAgentWindows` is `LIVE_AGENT_WINDOWS`, passed by the
 * caller so this module does not load the shared protocol. Only Windows builds stage it.
 */
export function windowsLiveControlStaged(input: {
  readonly platform: string;
  readonly liveAgentWindows: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): boolean {
  if (input.platform !== "win") return false;
  return input.liveAgentWindows || input.env?.[WINDOWS_LIVE_CONTROL_HELPER_ENV] === "1";
}

/** Where cargo writes the release helper for `arch`, relative to the repository. */
export function windowsLiveControlBinary(arch: WindowsLiveControlArch): string {
  return NodePath.posix.join(
    "native/live-control-windows/target",
    WINDOWS_LIVE_CONTROL_TARGETS[arch],
    "release",
    WINDOWS_LIVE_CONTROL_NAME,
  );
}

export class WindowsLocalSpeechHashMismatchError extends Error {
  readonly what: string;
  readonly expected: string;
  readonly actual: string;
  constructor(what: string, expected: string, actual: string) {
    super(
      `SHA-256 of ${what} is ${actual}, expected ${expected}. The pinned sherpa-onnx release asset changed; update the pins only after checking the new file.`,
    );
    this.name = "WindowsLocalSpeechHashMismatchError";
    this.what = what;
    this.expected = expected;
    this.actual = actual;
  }
}

/** The part of `fetch` staging uses; tests pass a fake. */
export type WindowsLocalSpeechFetch = (
  url: string,
  init: { readonly signal: AbortSignal; readonly redirect: "follow" },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/** Unpacks `members` of a .tar.bz2 into `destination`; tests pass a fake. */
export type WindowsLocalSpeechExtract = (
  archive: string,
  destination: string,
  members: ReadonlyArray<string>,
  signal?: AbortSignal,
) => Promise<void>;

/**
 * On Windows, System32's bsdtar: it reads bz2, and a GNU tar from Git for Windows earlier on PATH
 * would read `C:\...` as a remote host.
 */
export function tarCommand(
  // oxlint-disable-next-line studio/no-global-process-runtime -- a plain build helper outside the Effect runtime; tests pass the platform.
  platform: string = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  return platform === "win32" && root ? NodePath.win32.join(root, "System32", "tar.exe") : "tar";
}

const extractWithTar: WindowsLocalSpeechExtract = (archive, destination, members, signal) =>
  new Promise((resolve, reject) => {
    const args = ["-xjf", archive, "-C", destination, ...members];
    NodeChildProcess.execFile(
      tarCommand(),
      args,
      { maxBuffer: 4 * 1024 * 1024, ...(signal ? { signal } : {}) },
      (error, _out, stderr) => {
        if (error)
          reject(
            new Error(`tar ${args.join(" ")} failed: ${String(stderr).trim() || error.message}`),
          );
        else resolve();
      },
    );
  });

function sha256(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

interface WindowsLocalSpeechStamp {
  readonly version: string;
  readonly archiveSha256: string;
  readonly libraries: Readonly<Record<string, string>>;
}

function stampOf(pin: WindowsLocalSpeechPin): WindowsLocalSpeechStamp {
  return { version: pin.version, archiveSha256: pin.archiveSha256, libraries: pin.libraries };
}

/** The verified libraries of a cache folder for `pin`, or null. Every byte is hashed again. */
async function readCache(
  directory: string,
  pin: WindowsLocalSpeechPin,
): Promise<Map<WindowsLocalSpeechLibrary, Uint8Array> | null> {
  try {
    const stamp = JSON.parse(
      await NodeFSP.readFile(NodePath.join(directory, WINDOWS_LOCAL_SPEECH_STAMP_NAME), "utf8"),
    ) as unknown;
    if (JSON.stringify(stamp) !== JSON.stringify(stampOf(pin))) return null;
    const files = new Map<WindowsLocalSpeechLibrary, Uint8Array>();
    for (const name of WINDOWS_LOCAL_SPEECH_LIBRARIES) {
      const bytes = await NodeFSP.readFile(NodePath.join(directory, name));
      if (sha256(bytes) !== pin.libraries[name]) return null;
      files.set(name, bytes);
    }
    return files;
  } catch {
    return null;
  }
}

async function download(
  pin: WindowsLocalSpeechPin,
  fetchArchive: WindowsLocalSpeechFetch,
  extract: WindowsLocalSpeechExtract,
  work: string,
  log: (line: string) => void,
  signal: AbortSignal | undefined,
): Promise<Map<WindowsLocalSpeechLibrary, Uint8Array>> {
  log(`Downloading ${pin.archiveUrl}`);
  // A stalled transfer must end: 15 minutes is the same cap the macOS stager gives curl.
  const timeout = AbortSignal.timeout(900_000);
  const response = await fetchArchive(pin.archiveUrl, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(`Download of ${pin.archiveUrl} failed with HTTP ${String(response.status)}.`);
  }
  const archive = new Uint8Array(await response.arrayBuffer());
  // Checked before anything is written or unpacked.
  const actual = sha256(archive);
  if (actual !== pin.archiveSha256) {
    throw new WindowsLocalSpeechHashMismatchError(pin.archiveUrl, pin.archiveSha256, actual);
  }
  const archivePath = NodePath.join(work, "sherpa-onnx.tar.bz2");
  await NodeFSP.writeFile(archivePath, archive);
  const unpacked = NodePath.join(work, "unpacked");
  await NodeFSP.mkdir(unpacked);
  const members = WINDOWS_LOCAL_SPEECH_LIBRARIES.map((name) => `${pin.archiveRoot}/lib/${name}`);
  await extract(archivePath, unpacked, members, signal);
  const files = new Map<WindowsLocalSpeechLibrary, Uint8Array>();
  for (const name of WINDOWS_LOCAL_SPEECH_LIBRARIES) {
    const bytes = await NodeFSP.readFile(NodePath.join(unpacked, pin.archiveRoot, "lib", name));
    const got = sha256(bytes);
    if (got !== pin.libraries[name]) {
      throw new WindowsLocalSpeechHashMismatchError(
        `${name} in ${pin.archiveUrl}`,
        pin.libraries[name],
        got,
      );
    }
    files.set(name, bytes);
  }
  return files;
}

export interface StageWindowsLocalSpeechOptions {
  readonly arch: WindowsLiveControlArch;
  /** The helper's folder; the libraries are written next to it. */
  readonly destination: string;
  /** Keeps verified libraries between builds; never trusted without hashing them again. */
  readonly cache?: string;
  /** Defaults to the global fetch. */
  readonly fetch?: WindowsLocalSpeechFetch;
  /** Defaults to tar (System32's bsdtar on Windows). */
  readonly extract?: WindowsLocalSpeechExtract;
  /** Defaults to WINDOWS_LOCAL_SPEECH_PINS; tests pass their own. */
  readonly pins?: Readonly<Record<WindowsLiveControlArch, WindowsLocalSpeechPin>>;
  readonly log?: (line: string) => void;
  readonly signal?: AbortSignal;
}

export interface StagedWindowsLocalSpeech {
  /** Absolute paths of the staged libraries, in WINDOWS_LOCAL_SPEECH_LIBRARIES order. */
  readonly libraries: ReadonlyArray<string>;
  /** False when a verified cache served them. */
  readonly downloaded: boolean;
}

/**
 * Downloads, verifies and writes the two libraries for `arch` into `destination`. A cache folder
 * for the current pins whose files still hash right is used instead of the network.
 */
export async function stageWindowsLocalSpeech(
  options: StageWindowsLocalSpeechOptions,
): Promise<StagedWindowsLocalSpeech> {
  const pin = (options.pins ?? WINDOWS_LOCAL_SPEECH_PINS)[options.arch];
  const log = options.log ?? (() => {});
  const destination = NodePath.resolve(options.destination);
  const cache = options.cache ? NodePath.resolve(options.cache) : undefined;
  let files = cache ? await readCache(cache, pin) : null;
  const downloaded = files === null;
  if (files === null) {
    // Beside the cache (or inside the destination), never in the destination's final names.
    const parent = cache ? NodePath.dirname(cache) : destination;
    await NodeFSP.mkdir(parent, { recursive: true });
    const work = await NodeFSP.mkdtemp(NodePath.join(parent, ".sherpa-onnx-staging-"));
    try {
      files = await download(
        pin,
        options.fetch ?? (fetch as WindowsLocalSpeechFetch),
        options.extract ?? extractWithTar,
        work,
        log,
        options.signal,
      );
    } finally {
      await NodeFSP.rm(work, { recursive: true, force: true });
    }
    if (cache) {
      await NodeFSP.rm(cache, { recursive: true, force: true });
      await NodeFSP.mkdir(cache, { recursive: true });
      for (const [name, bytes] of files) await NodeFSP.writeFile(NodePath.join(cache, name), bytes);
      await NodeFSP.writeFile(
        NodePath.join(cache, WINDOWS_LOCAL_SPEECH_STAMP_NAME),
        `${JSON.stringify(stampOf(pin))}\n`,
      );
    }
  } else {
    log(`sherpa-onnx ${pin.version} for Windows ${options.arch} is already staged in ${cache}.`);
  }
  await NodeFSP.mkdir(destination, { recursive: true });
  const libraries: string[] = [];
  for (const name of WINDOWS_LOCAL_SPEECH_LIBRARIES) {
    const target = NodePath.join(destination, name);
    await NodeFSP.writeFile(target, files.get(name)!);
    libraries.push(target);
  }
  return { libraries, downloaded };
}
