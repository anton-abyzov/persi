// @effect-diagnostics nodeBuiltinImport:off - Tests write a fake helper and read staged files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  createBuildConfig,
  stageLiveControlWindows,
  validateWindowsPackagedPayload,
  type WindowsPackagedPayloadValidationError,
  WINDOWS_LIVE_CONTROL_EXTRA_RESOURCES,
  WINDOWS_LIVE_CONTROL_FILE_EXCLUSIONS,
} from "./build-desktop-artifact.ts";
import {
  WINDOWS_LIVE_CONTROL_FILES,
  WINDOWS_LIVE_CONTROL_NAME,
  WINDOWS_LOCAL_SPEECH_LIBRARIES,
  windowsLiveControlBinary,
} from "./lib/windows-live-control.ts";
import {
  ARCHIVE_BYTES,
  fakeExtract,
  fakeFetch,
  tempDir,
  TEST_PINS,
  withEnv,
} from "./lib/windows-live-control.testkit.ts";

// The build script's Windows helper staging, config and payload check. These cases live here, not
// in scripts/lib, because apps/desktop's typecheck includes scripts/lib and the build script
// imports files that project does not list.
it.layer(NodeServices.layer)("Persi Jarvis helper in the Windows desktop build", (it) => {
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
      assert.notInclude(resources(mac), JSON.stringify(WINDOWS_LIVE_CONTROL_EXTRA_RESOURCES[0]));
      assert.notInclude(resources(mac), '"to":"jarvis"');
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
