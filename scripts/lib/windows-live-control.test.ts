// @effect-diagnostics nodeBuiltinImport:off - Tests write fake archives and read staged files.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";

import { MAC_LOCAL_SPEECH_PINS } from "./mac-live-control.ts";
import {
  WINDOWS_LIVE_CONTROL_FILES,
  WINDOWS_LIVE_CONTROL_SIGN_EXTS,
  WINDOWS_LIVE_CONTROL_TARGETS,
  WINDOWS_LOCAL_SPEECH_LIBRARIES,
  WINDOWS_LOCAL_SPEECH_PINS,
  WindowsLocalSpeechHashMismatchError,
  stageWindowsLocalSpeech,
  tarCommand,
  windowsLiveControlBinary,
  windowsLiveControlStaged,
} from "./windows-live-control.ts";
import {
  ARCHIVE_BYTES,
  fakeExtract,
  fakeFetch,
  LIBRARY_BYTES,
  sha256,
  tempDir,
  TEST_PINS,
} from "./windows-live-control.testkit.ts";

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

  // apps/desktop/src/window/LiveControl.ts imports the name, folder and targets from here.
  it("builds the helper for the cargo target the desktop runs in development", () => {
    assert.deepStrictEqual(WINDOWS_LIVE_CONTROL_TARGETS, {
      x64: "x86_64-pc-windows-msvc",
      arm64: "aarch64-pc-windows-msvc",
    });
    assert.strictEqual(
      windowsLiveControlBinary("arm64"),
      "native/live-control-windows/target/aarch64-pc-windows-msvc/release/persi-live-control.exe",
    );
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
});
