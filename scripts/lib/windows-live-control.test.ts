// @effect-diagnostics nodeBuiltinImport:off - Tests write fake archives and read staged files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import {
  createBuildConfig,
  stageLiveControlWindows,
  validateWindowsPackagedPayload,
  type WindowsPackagedPayloadValidationError,
  WINDOWS_LIVE_CONTROL_EXTRA_RESOURCES,
  WINDOWS_LIVE_CONTROL_FILE_EXCLUSIONS,
} from "../build-desktop-artifact.ts";
import { MAC_LOCAL_SPEECH_PINS } from "./mac-live-control.ts";
import {
  WINDOWS_LIVE_CONTROL_FILES,
  WINDOWS_LIVE_CONTROL_NAME,
  WINDOWS_LIVE_CONTROL_SIGN_EXTS,
  WINDOWS_LIVE_CONTROL_TARGETS,
  WINDOWS_LOCAL_SPEECH_LIBRARIES,
  WINDOWS_LOCAL_SPEECH_PINS,
  WindowsLocalSpeechHashMismatchError,
  stageWindowsLocalSpeech,
  tarCommand,
  windowsLiveControlBinary,
  windowsLiveControlStaged,
  type WindowsLiveControlArch,
  type WindowsLocalSpeechExtract,
  type WindowsLocalSpeechFetch,
  type WindowsLocalSpeechPin,
} from "./windows-live-control.ts";

const sha256 = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const LIBRARY_BYTES: Record<string, string> = {
  "sherpa-onnx-c-api.dll": "fake sherpa-onnx C API",
  "onnxruntime.dll": "fake ONNX Runtime",
};
const ARCHIVE_BYTES = "fake sherpa-onnx archive";

/** Pins that match the fake bytes, for both CPUs. */
const TEST_PINS: Record<WindowsLiveControlArch, WindowsLocalSpeechPin> = Object.fromEntries(
  (["x64", "arm64"] as const).map((arch) => [
    arch,
    {
      version: "v0.0.0-test",
      archiveUrl: `https://example.invalid/sherpa-onnx-test-${arch}.tar.bz2`,
      archiveSha256: sha256(ARCHIVE_BYTES),
      archiveBytes: ARCHIVE_BYTES.length,
      archiveRoot: `sherpa-onnx-test-${arch}`,
      libraries: {
        "sherpa-onnx-c-api.dll": sha256(LIBRARY_BYTES["sherpa-onnx-c-api.dll"]!),
        "onnxruntime.dll": sha256(LIBRARY_BYTES["onnxruntime.dll"]!),
      },
    },
  ]),
) as Record<WindowsLiveControlArch, WindowsLocalSpeechPin>;

function fakeFetch(body: string, status = 200) {
  const calls: string[] = [];
  const fetch: WindowsLocalSpeechFetch = async (url) => {
    calls.push(url);
    return {
      ok: status >= 200 && status < 300,
      status,
      arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer,
    };
  };
  return { fetch, calls };
}

/** Writes each requested member with `bytes` (default: the bytes the test pins expect). */
function fakeExtract(bytes: Record<string, string> = LIBRARY_BYTES) {
  const calls: Array<ReadonlyArray<string>> = [];
  const extract: WindowsLocalSpeechExtract = async (_archive, destination, members) => {
    calls.push(members);
    for (const member of members) {
      const file = NodePath.join(destination, ...member.split("/"));
      await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
      await NodeFSP.writeFile(file, bytes[NodePath.basename(member)] ?? "");
    }
  };
  return { extract, calls };
}

function tempDir(): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "windows-live-control-test-"));
}

const withEnv = (env: Record<string, string>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.layer(NodeServices.layer)("Persi Jarvis helper packaging for Windows", (it) => {
  it("stages only for a Windows build with the switch on or STUDIO_JARVIS_WINDOWS_HELPER=1", () => {
    const cases: Array<[string, boolean, string | undefined, boolean]> = [
      ["win", false, undefined, false],
      ["win", false, "", false],
      ["win", false, "0", false],
      ["win", false, "true", false],
      ["win", false, "1", true],
      ["win", true, undefined, true],
      ["mac", true, "1", false],
      ["linux", true, "1", false],
    ];
    for (const [platform, liveAgentWindows, value, expected] of cases) {
      assert.strictEqual(
        windowsLiveControlStaged({
          platform,
          liveAgentWindows,
          env: value === undefined ? {} : { STUDIO_JARVIS_WINDOWS_HELPER: value },
        }),
        expected,
        `${platform}, switch ${String(liveAgentWindows)}, env ${String(value)}`,
      );
    }
  });

  it("keeps the helper name and cargo targets equal to the desktop's copy", () => {
    assert.deepStrictEqual(WINDOWS_LIVE_CONTROL_TARGETS, {
      x64: "x86_64-pc-windows-msvc",
      arm64: "aarch64-pc-windows-msvc",
    });
    assert.strictEqual(
      windowsLiveControlBinary("arm64"),
      "native/live-control-windows/target/aarch64-pc-windows-msvc/release/persi-live-control.exe",
    );
    // apps/desktop/src/window/LiveControl.ts holds the other copy; this fails when they drift.
    const desktop = NodeFS.readFileSync(
      new URL("../../apps/desktop/src/window/LiveControl.ts", import.meta.url),
      "utf8",
    );
    assert.include(desktop, `WINDOWS_LIVE_CONTROL_NAME = "${WINDOWS_LIVE_CONTROL_NAME}"`);
    assert.include(desktop, `"jarvis", WINDOWS_LIVE_CONTROL_NAME`);
    for (const [arch, target] of Object.entries(WINDOWS_LIVE_CONTROL_TARGETS)) {
      assert.include(desktop, `${arch}: "${target}"`);
    }
  });

  it("pins one sherpa-onnx archive per CPU at the macOS tag, with both libraries", () => {
    for (const arch of ["x64", "arm64"] as const) {
      const pin = WINDOWS_LOCAL_SPEECH_PINS[arch];
      assert.strictEqual(pin.version, MAC_LOCAL_SPEECH_PINS.version);
      assert.strictEqual(
        pin.archiveUrl,
        `https://github.com/k2-fsa/sherpa-onnx/releases/download/${pin.version}/${pin.archiveRoot}.tar.bz2`,
      );
      assert.include(pin.archiveRoot, `-win-${arch}-shared-MT-Release-no-tts-lib`);
      assert.match(pin.archiveSha256, /^[0-9a-f]{64}$/u);
      assert.isAbove(pin.archiveBytes, 1_000_000);
      assert.deepStrictEqual(
        Object.keys(pin.libraries).sort(),
        [...WINDOWS_LOCAL_SPEECH_LIBRARIES].sort(),
      );
      for (const digest of Object.values(pin.libraries)) assert.match(digest, /^[0-9a-f]{64}$/u);
    }
    assert.notStrictEqual(
      WINDOWS_LOCAL_SPEECH_PINS.x64.archiveSha256,
      WINDOWS_LOCAL_SPEECH_PINS.arm64.archiveSha256,
    );
    assert.deepStrictEqual(
      [...WINDOWS_LIVE_CONTROL_FILES],
      ["persi-live-control.exe", "sherpa-onnx-c-api.dll", "onnxruntime.dll"],
    );
    assert.deepStrictEqual(
      [...WINDOWS_LIVE_CONTROL_SIGN_EXTS],
      ["sherpa-onnx-c-api.dll", "onnxruntime.dll"],
    );
  });

  it("uses System32's tar on Windows and tar elsewhere", () => {
    assert.strictEqual(
      tarCommand("win32", { SystemRoot: "C:\\Windows" }),
      "C:\\Windows\\System32\\tar.exe",
    );
    assert.strictEqual(tarCommand("darwin", {}), "tar");
  });

  it("downloads, checks and stages both libraries, then serves them from the checked cache", async () => {
    const root = tempDir();
    try {
      const destination = NodePath.join(root, "jarvis");
      const cache = NodePath.join(root, "cache", "x64");
      const first = fakeFetch(ARCHIVE_BYTES);
      const unpack = fakeExtract();
      const staged = await stageWindowsLocalSpeech({
        arch: "x64",
        destination,
        cache,
        pins: TEST_PINS,
        fetch: first.fetch,
        extract: unpack.extract,
      });
      assert.isTrue(staged.downloaded);
      assert.deepStrictEqual(first.calls, [TEST_PINS.x64.archiveUrl]);
      assert.deepStrictEqual(unpack.calls, [
        [
          "sherpa-onnx-test-x64/lib/sherpa-onnx-c-api.dll",
          "sherpa-onnx-test-x64/lib/onnxruntime.dll",
        ],
      ]);
      assert.deepStrictEqual((await NodeFSP.readdir(destination)).sort(), [
        "onnxruntime.dll",
        "sherpa-onnx-c-api.dll",
      ]);
      for (const name of WINDOWS_LOCAL_SPEECH_LIBRARIES) {
        assert.strictEqual(
          await NodeFSP.readFile(NodePath.join(destination, name), "utf8"),
          LIBRARY_BYTES[name],
        );
      }

      const again = fakeFetch(ARCHIVE_BYTES);
      const second = await stageWindowsLocalSpeech({
        arch: "x64",
        destination: NodePath.join(root, "jarvis-2"),
        cache,
        pins: TEST_PINS,
        fetch: again.fetch,
        extract: fakeExtract().extract,
      });
      assert.isFalse(second.downloaded);
      assert.deepStrictEqual(again.calls, []);

      // A cached library that no longer hashes right is never used: the archive comes again.
      await NodeFSP.writeFile(NodePath.join(cache, "onnxruntime.dll"), "tampered");
      const third = fakeFetch(ARCHIVE_BYTES);
      const refreshed = await stageWindowsLocalSpeech({
        arch: "x64",
        destination: NodePath.join(root, "jarvis-3"),
        cache,
        pins: TEST_PINS,
        fetch: third.fetch,
        extract: fakeExtract().extract,
      });
      assert.isTrue(refreshed.downloaded);
      assert.strictEqual(third.calls.length, 1);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses an archive whose SHA-256 is not the pin, before unpacking anything", async () => {
    const root = tempDir();
    try {
      const destination = NodePath.join(root, "jarvis");
      const unpack = fakeExtract();
      const error = await stageWindowsLocalSpeech({
        arch: "arm64",
        destination,
        cache: NodePath.join(root, "cache", "arm64"),
        pins: TEST_PINS,
        fetch: fakeFetch("a moved release asset").fetch,
        extract: unpack.extract,
      }).then(
        () => null,
        (cause: unknown) => cause,
      );
      assert.instanceOf(error, WindowsLocalSpeechHashMismatchError);
      assert.strictEqual(
        (error as WindowsLocalSpeechHashMismatchError).actual,
        sha256("a moved release asset"),
      );
      assert.deepStrictEqual(unpack.calls, []);
      assert.isFalse(NodeFS.existsSync(NodePath.join(destination, "onnxruntime.dll")));
      assert.isFalse(NodeFS.existsSync(NodePath.join(root, "cache", "arm64")));
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a library whose SHA-256 is not the pin, and an HTTP error", async () => {
    const root = tempDir();
    try {
      const destination = NodePath.join(root, "jarvis");
      const error = await stageWindowsLocalSpeech({
        arch: "x64",
        destination,
        pins: TEST_PINS,
        fetch: fakeFetch(ARCHIVE_BYTES).fetch,
        extract: fakeExtract({ ...LIBRARY_BYTES, "onnxruntime.dll": "swapped" }).extract,
      }).then(
        () => null,
        (cause: unknown) => cause,
      );
      assert.instanceOf(error, WindowsLocalSpeechHashMismatchError);
      assert.include((error as Error).message, "onnxruntime.dll");
      assert.deepStrictEqual(
        NodeFS.existsSync(destination) ? await NodeFSP.readdir(destination) : [],
        [],
      );

      const missing = await stageWindowsLocalSpeech({
        arch: "x64",
        destination,
        pins: TEST_PINS,
        fetch: fakeFetch("", 404).fetch,
        extract: fakeExtract().extract,
      }).then(
        () => null,
        (cause: unknown) => cause,
      );
      assert.include((missing as Error).message, "HTTP 404");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it.effect("stages nothing for a Windows build with the switch off and the variable unset", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const stageResourcesDir = NodePath.join(root, "stage");
      // A folder an earlier run left behind must not ship.
      NodeFS.mkdirSync(NodePath.join(stageResourcesDir, "jarvis"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(stageResourcesDir, "jarvis", WINDOWS_LIVE_CONTROL_NAME),
        "old",
      );
      const fetch = fakeFetch(ARCHIVE_BYTES);
      const staged = yield* stageLiveControlWindows({
        repoRoot: root,
        stageResourcesDir,
        platform: "win",
        arch: "x64",
        verbose: false,
        liveAgentWindows: false,
        fetch: fetch.fetch,
        pins: TEST_PINS,
      }).pipe(withEnv({}));
      assert.isFalse(staged);
      assert.isFalse(NodeFS.existsSync(NodePath.join(stageResourcesDir, "jarvis")));
      assert.deepStrictEqual(fetch.calls, []);

      // Never on macOS, whatever the variable says.
      const mac = yield* stageLiveControlWindows({
        repoRoot: root,
        stageResourcesDir,
        platform: "mac",
        arch: "arm64",
        verbose: false,
        liveAgentWindows: true,
        fetch: fetch.fetch,
        pins: TEST_PINS,
      }).pipe(withEnv({ STUDIO_JARVIS_WINDOWS_HELPER: "1" }));
      assert.isFalse(mac);
      assert.deepStrictEqual(fetch.calls, []);
      NodeFS.rmSync(root, { recursive: true, force: true });
    }),
  );

  it.effect("stages the helper and both libraries in jarvis/ when the variable asks for it", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const binary = NodePath.join(root, ...windowsLiveControlBinary("arm64").split("/"));
      NodeFS.mkdirSync(NodePath.dirname(binary), { recursive: true });
      NodeFS.writeFileSync(binary, "cached helper");
      const stageResourcesDir = NodePath.join(root, "stage");
      const staged = yield* stageLiveControlWindows({
        repoRoot: root,
        stageResourcesDir,
        platform: "win",
        arch: "arm64",
        verbose: false,
        liveAgentWindows: false,
        fetch: fakeFetch(ARCHIVE_BYTES).fetch,
        extract: fakeExtract().extract,
        pins: TEST_PINS,
      }).pipe(
        withEnv({
          STUDIO_JARVIS_WINDOWS_HELPER: "1",
          STUDIO_DESKTOP_REUSE_LIVE_CONTROL_WINDOWS: "true",
        }),
      );
      assert.isTrue(staged);
      const jarvis = NodePath.join(stageResourcesDir, "jarvis");
      assert.deepStrictEqual(
        NodeFS.readdirSync(jarvis).sort(),
        [...WINDOWS_LIVE_CONTROL_FILES].sort(),
      );
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(jarvis, WINDOWS_LIVE_CONTROL_NAME), "utf8"),
        "cached helper",
      );

      // No release build: the staging fails instead of shipping an empty folder.
      const unbuilt = yield* stageLiveControlWindows({
        repoRoot: root,
        stageResourcesDir: NodePath.join(root, "stage-2"),
        platform: "win",
        arch: "x64",
        verbose: false,
        liveAgentWindows: true,
        fetch: fakeFetch(ARCHIVE_BYTES).fetch,
        extract: fakeExtract().extract,
        pins: TEST_PINS,
      }).pipe(withEnv({ STUDIO_DESKTOP_REUSE_LIVE_CONTROL_WINDOWS: "true" }), Effect.flip);
      assert.strictEqual(unbuilt._tag, "WindowsLiveControlBuildOutputMissingError");

      // A swapped archive fails the build.
      const x64 = NodePath.join(root, ...windowsLiveControlBinary("x64").split("/"));
      NodeFS.mkdirSync(NodePath.dirname(x64), { recursive: true });
      NodeFS.writeFileSync(x64, "cached helper");
      const hashRefused = yield* stageLiveControlWindows({
        repoRoot: root,
        stageResourcesDir: NodePath.join(root, "stage-3"),
        platform: "win",
        arch: "x64",
        verbose: false,
        liveAgentWindows: true,
        fetch: fakeFetch("not the pinned archive").fetch,
        extract: fakeExtract().extract,
        pins: TEST_PINS,
      }).pipe(withEnv({ STUDIO_DESKTOP_REUSE_LIVE_CONTROL_WINDOWS: "true" }), Effect.flip);
      assert.strictEqual(hashRefused._tag, "WindowsLiveControlStagingError");
      assert.include(hashRefused.message, "SHA-256");
      NodeFS.rmSync(root, { recursive: true, force: true });
    }),
  );

  it.effect("lists, excludes and signs the helper only in a build that staged it", () =>
    Effect.gen(function* () {
      const plain = yield* createBuildConfig(
        "win",
        "nsis",
        "1.2.3",
        false,
        false,
        undefined,
        undefined,
      );
      const withHelper = yield* createBuildConfig(
        "win",
        "nsis",
        "1.2.3",
        false,
        false,
        undefined,
        undefined,
        false,
        "x64",
        undefined,
        true,
      );
      const mac = yield* createBuildConfig(
        "mac",
        "dmg",
        "1.2.3",
        false,
        false,
        undefined,
        undefined,
        false,
        "arm64",
        undefined,
        true,
      );
      const resources = (config: Record<string, unknown>) =>
        JSON.stringify(config.extraResources ?? []);
      const files = (config: Record<string, unknown>) => config.files as ReadonlyArray<string>;
      const win = (config: Record<string, unknown>) => config.win as Record<string, unknown>;

      assert.notInclude(resources(plain), "jarvis");
      assert.notProperty(win(plain), "signExts");
      assert.isFalse(files(plain).some((entry) => entry.includes("jarvis")));
      assert.notInclude(resources(mac), "jarvis");
      assert.isFalse(files(mac).some((entry) => entry.includes("jarvis")));

      assert.include(
        resources(withHelper),
        JSON.stringify(WINDOWS_LIVE_CONTROL_EXTRA_RESOURCES[0]),
      );
      assert.deepStrictEqual(win(withHelper).signExts, [
        "sherpa-onnx-c-api.dll",
        "onnxruntime.dll",
      ]);
      for (const exclusion of WINDOWS_LIVE_CONTROL_FILE_EXCLUSIONS) {
        assert.include(files(withHelper), exclusion);
      }
      // Everything else is the same as without the helper.
      const { signExts: _signExts, ...rest } = win(withHelper);
      assert.deepStrictEqual(rest, win(plain));
    }).pipe(withEnv({})),
  );

  it.effect("the payload check requires the helper when staged and refuses it otherwise", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const resources = NodePath.join(root, "win-unpacked", "resources");
      const jarvis = NodePath.join(resources, "jarvis");
      NodeFS.mkdirSync(resources, { recursive: true });
      const check = (expectJarvisHelper?: boolean) =>
        validateWindowsPackagedPayload({
          stageDistDir: root,
          appExecutableName: "Persi.exe",
          targetArch: "x64",
          appVersion: "1.2.3",
          ...(expectJarvisHelper === undefined ? {} : { expectJarvisHelper }),
        }).pipe(
          Effect.flip,
          Effect.map((error) => {
            assert.strictEqual(error._tag, "WindowsPackagedPayloadValidationError");
            return error as WindowsPackagedPayloadValidationError;
          }),
        );

      // No jarvis folder: the Jarvis check passes and the next check (the server sidecar) fails.
      assert.strictEqual((yield* check()).reason, "sidecar-missing");
      assert.strictEqual((yield* check(false)).reason, "sidecar-missing");

      // Not staged, even an empty folder is refused.
      NodeFS.mkdirSync(jarvis);
      const empty = yield* check();
      assert.strictEqual(empty.reason, "jarvis-helper-unexpected");
      assert.deepStrictEqual(empty.missingFiles, ["jarvis/"]);

      const missing = yield* check(true);
      assert.strictEqual(missing.reason, "jarvis-helper-missing");
      assert.deepStrictEqual(missing.missingFiles, [
        "jarvis/persi-live-control.exe",
        "jarvis/sherpa-onnx-c-api.dll",
        "jarvis/onnxruntime.dll",
      ]);

      NodeFS.writeFileSync(NodePath.join(jarvis, WINDOWS_LIVE_CONTROL_NAME), "helper");
      const unexpected = yield* check();
      assert.strictEqual(unexpected.reason, "jarvis-helper-unexpected");
      assert.deepStrictEqual(unexpected.missingFiles, ["jarvis/persi-live-control.exe"]);
      assert.strictEqual((yield* check(true)).reason, "jarvis-helper-missing");

      for (const name of WINDOWS_LOCAL_SPEECH_LIBRARIES) {
        NodeFS.writeFileSync(NodePath.join(jarvis, name), "library");
      }
      assert.strictEqual((yield* check(true)).reason, "sidecar-missing");

      // Any other file is refused either way: a stray library ships nowhere unchecked.
      NodeFS.writeFileSync(NodePath.join(jarvis, "onnxruntime_providers_shared.dll"), "stray");
      const stray = yield* check(true);
      assert.strictEqual(stray.reason, "jarvis-helper-unexpected");
      assert.deepStrictEqual(stray.missingFiles, ["jarvis/onnxruntime_providers_shared.dll"]);
      const leaked = yield* check();
      assert.strictEqual(leaked.reason, "jarvis-helper-unexpected");
      assert.deepStrictEqual(leaked.missingFiles, [
        "jarvis/onnxruntime.dll",
        "jarvis/onnxruntime_providers_shared.dll",
        "jarvis/persi-live-control.exe",
        "jarvis/sherpa-onnx-c-api.dll",
      ]);
      NodeFS.rmSync(root, { recursive: true, force: true });
    }).pipe(withEnv({})),
  );
});
