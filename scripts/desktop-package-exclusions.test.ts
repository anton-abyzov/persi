// @effect-diagnostics nodeBuiltinImport:off - Tests use Node's resolver and glob matcher to check package exclusions.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { build } from "vite-plus/pack";

import { packWindowsServerAsar } from "./build-desktop-artifact.ts";
import { BUNDLE_MINIFY, moduleMarkersFromSourceMap } from "./lib/bundle-minify.ts";
import { findInlinedExternalPackages } from "./lib/cli-external-packages.ts";
import {
  LINUX_NATIVE_EXCLUSIONS,
  MAC_STAGED_ADDON_EXCLUSIONS,
  RESOURCE_MONITOR_STAGING_EXCLUSIONS,
  UNUSED_NODE_MODULES_FILE_EXCLUSIONS,
  UNUSED_NODE_MODULES_GLOBS,
  WINDOWS_FILE_EXCLUSIONS,
  windowsServerUnusedGlobs,
} from "./lib/desktop-package-exclusions.ts";

const excludedBy = (file: string, exclusions: ReadonlyArray<string>) =>
  exclusions.some((glob) =>
    NodePath.matchesGlob(file, glob.startsWith("!") ? glob.slice(1) : glob),
  );

const serverRequire = NodeModule.createRequire(
  NodeURL.fileURLToPath(new URL("../apps/server/package.json", import.meta.url)),
);

/** `node_modules/<name>/<file>` for the file Node's `require` loads for NAME from the server. */
function requiredFile(name: string): string {
  const entry = NodeFS.realpathSync(serverRequire.resolve(name));
  let directory = NodePath.dirname(entry);
  // Folders such as dist/cjs carry their own package.json with only a "type".
  const packageName = (folder: string) => {
    const manifest = NodePath.join(folder, "package.json");
    if (!NodeFS.existsSync(manifest)) return undefined;
    return (JSON.parse(NodeFS.readFileSync(manifest, "utf8")) as { name?: string }).name;
  };
  const installedName = name === "typescript-legacy" ? "typescript" : name;
  while (packageName(directory) !== installedName) directory = NodePath.dirname(directory);
  const relative = NodePath.relative(directory, entry).split(NodePath.sep).join("/");
  return `node_modules/${name}/${relative}`;
}

describe("desktop package exclusions", () => {
  it("never drops the file Node's require loads for a trimmed package", () => {
    for (const name of ["@cursor/sdk", "typescript-legacy"]) {
      const file = requiredFile(name);
      assert.isFalse(excludedBy(file, UNUSED_NODE_MODULES_FILE_EXCLUSIONS), file);
      assert.isFalse(excludedBy(file, UNUSED_NODE_MODULES_GLOBS), file);
    }
    assert.strictEqual(requiredFile("@cursor/sdk"), "node_modules/@cursor/sdk/dist/cjs/index.js");
    assert.strictEqual(
      requiredFile("typescript-legacy"),
      "node_modules/typescript-legacy/lib/typescript.js",
    );
  });

  it("drops the unused SDK builds, compiler programs, locales, sources and headers", () => {
    for (const file of [
      "node_modules/@cursor/sdk/dist/esm/index.js",
      "node_modules/@cursor/sdk/dist/bundled/index.js",
      "node_modules/typescript-legacy/lib/_tsc.js",
      "node_modules/typescript-legacy/lib/_tsserver.js",
      "node_modules/typescript-legacy/lib/_typingsInstaller.js",
      "node_modules/typescript-legacy/lib/watchGuard.js",
      "node_modules/typescript-legacy/lib/ja/diagnosticMessages.generated.json",
      "node_modules/typescript-legacy/lib/pt-br/diagnosticMessages.generated.json",
      "node_modules/zod/src/v4/classic/tests/string.test.ts",
      "node_modules/@cursor/sdk/node_modules/zod/src/index.ts",
      "node_modules/node-addon-api/napi.h",
    ]) {
      assert.isTrue(excludedBy(file, UNUSED_NODE_MODULES_FILE_EXCLUSIONS), file);
      assert.isTrue(excludedBy(file, UNUSED_NODE_MODULES_GLOBS), file);
    }
    for (const file of [
      "node_modules/@cursor/sdk/dist/cjs/458.js",
      "node_modules/@cursor/sdk/package.json",
      "node_modules/typescript-legacy/lib/typescript.js",
      "node_modules/typescript-legacy/package.json",
      "node_modules/zod/index.cjs",
      "node_modules/zod/v4/classic/index.cjs",
      "node_modules/zod/index.d.ts",
      "node_modules/node-addon-api/index.js",
    ]) {
      assert.isFalse(excludedBy(file, UNUSED_NODE_MODULES_FILE_EXCLUSIONS), file);
    }
  });

  it("keeps the resource monitor the app runs and drops its copies inside app.asar", () => {
    assert.isTrue(
      excludedBy(
        "apps/desktop/prod-resources/resource-monitor/studio-resource-monitor",
        RESOURCE_MONITOR_STAGING_EXCLUSIONS,
      ),
    );
    assert.isTrue(
      excludedBy(
        "apps/desktop/resources/resource-monitor/studio-resource-monitor.exe",
        RESOURCE_MONITOR_STAGING_EXCLUSIONS,
      ),
    );
    assert.isFalse(
      excludedBy("apps/desktop/prod-resources/icon.icns", RESOURCE_MONITOR_STAGING_EXCLUSIONS),
    );
  });

  it("drops only the platform package copy of a staged addon", () => {
    const cases = [
      [MAC_STAGED_ADDON_EXCLUSIONS, "darwin-arm64"],
      [WINDOWS_FILE_EXCLUSIONS, "win32-x64-msvc"],
      [LINUX_NATIVE_EXCLUSIONS, "linux-x64-gnu"],
    ] as const;
    for (const [exclusions, keyringTarget] of cases) {
      assert.isTrue(
        excludedBy(
          `node_modules/@napi-rs/keyring-${keyringTarget}/keyring.${keyringTarget}.node`,
          exclusions,
        ),
      );
      assert.isFalse(
        excludedBy(`node_modules/@napi-rs/keyring/keyring.${keyringTarget}.node`, exclusions),
      );
      assert.isFalse(excludedBy("node_modules/@napi-rs/keyring/index.js", exclusions));
    }
    assert.isTrue(
      excludedBy(
        "node_modules/@clerk/electron-passkeys-darwin-arm64/electron-passkeys.darwin-arm64.node",
        MAC_STAGED_ADDON_EXCLUSIONS,
      ),
    );
    assert.isFalse(
      excludedBy(
        "node_modules/@clerk/electron-passkeys/electron-passkeys.darwin-arm64.node",
        MAC_STAGED_ADDON_EXCLUSIONS,
      ),
    );
  });

  it("drops musl builds on Linux and the ia32 ffi-rs build on Windows, and nothing they load", () => {
    assert.isTrue(
      excludedBy(
        "node_modules/@ff-labs/fff-bin-linux-x64-musl/libfff_c.so",
        LINUX_NATIVE_EXCLUSIONS,
      ),
    );
    assert.isTrue(
      excludedBy(
        "node_modules/@yuuang/ffi-rs-linux-arm64-musl/ffi-rs.linux-arm64-musl.node",
        LINUX_NATIVE_EXCLUSIONS,
      ),
    );
    assert.isFalse(
      excludedBy(
        "node_modules/@ff-labs/fff-bin-linux-x64-gnu/libfff_c.so",
        LINUX_NATIVE_EXCLUSIONS,
      ),
    );
    assert.isFalse(
      excludedBy(
        "node_modules/@yuuang/ffi-rs-linux-x64-gnu/ffi-rs.linux-x64-gnu.node",
        LINUX_NATIVE_EXCLUSIONS,
      ),
    );
    assert.isTrue(
      excludedBy(
        "node_modules/@yuuang/ffi-rs-win32-ia32-msvc/ffi-rs.win32-ia32-msvc.node",
        WINDOWS_FILE_EXCLUSIONS,
      ),
    );
    assert.isFalse(
      excludedBy(
        "node_modules/@yuuang/ffi-rs-win32-x64-msvc/ffi-rs.win32-x64-msvc.node",
        WINDOWS_FILE_EXCLUSIONS,
      ),
    );
  });

  it("keeps node-pty's loaded conpty in the Windows sidecar and drops the other copies", () => {
    const prebuilt = windowsServerUnusedGlobs({ nodePtyBuiltFromSource: false });
    const pty = "node_modules/node-pty";
    for (const file of [
      `${pty}/prebuilds/win32-x64/conpty.node`,
      `${pty}/prebuilds/win32-x64/conpty/conpty.dll`,
      `${pty}/prebuilds/win32-x64/conpty/OpenConsole.exe`,
      `${pty}/prebuilds/win32-x64/conpty_console_list.node`,
      `${pty}/lib/utils.js`,
      "node_modules/@napi-rs/keyring-win32-x64-msvc/keyring.win32-x64-msvc.node",
    ]) {
      assert.isFalse(excludedBy(file, prebuilt), file);
    }
    for (const file of [
      `${pty}/third_party/conpty/1.25.260303002/win10-x64/OpenConsole.exe`,
      `${pty}/build/Release/conpty/conpty.dll`,
      `${pty}/prebuilds/win32-x64/conpty.pdb`,
      `${pty}/prebuilds/darwin-arm64/pty.node`,
      `${pty}/prebuilds/linux-x64/pty.node`,
      "node_modules/@yuuang/ffi-rs-win32-ia32-msvc/ffi-rs.win32-ia32-msvc.node",
    ]) {
      assert.isTrue(excludedBy(file, prebuilt), file);
    }
    const sourceBuild = windowsServerUnusedGlobs({ nodePtyBuiltFromSource: true });
    assert.isFalse(excludedBy(`${pty}/build/Release/conpty/conpty.dll`, sourceBuild));
  });

  it.effect("packs build/Release/conpty only when node-pty was compiled from source", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "studio-conpty-sidecar-" });
      const pack = (name: string, files: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const sourceDir = path.join(root, name);
          for (const file of files) {
            yield* fs.makeDirectory(path.dirname(path.join(sourceDir, file)), { recursive: true });
            yield* fs.writeFileString(path.join(sourceDir, file), "native");
          }
          const asarPath = path.join(root, `${name}.asar`);
          yield* packWindowsServerAsar({ sourceDir, asarPath, arch: "x64" });
          return `${asarPath}.unpacked/node_modules/node-pty`;
        });
      const common = [
        "node_modules/node-pty/prebuilds/win32-x64/conpty.node",
        "node_modules/node-pty/prebuilds/win32-x64/conpty/conpty.dll",
        "node_modules/node-pty/build/Release/conpty/conpty.dll",
      ];
      const prebuilt = yield* pack("prebuilt", common);
      assert.isTrue(yield* fs.exists(path.join(prebuilt, "prebuilds/win32-x64/conpty/conpty.dll")));
      assert.isFalse(yield* fs.exists(path.join(prebuilt, "build/Release/conpty")));
      const compiled = yield* pack("compiled", [
        ...common,
        "node_modules/node-pty/build/Release/conpty.node",
      ]);
      assert.isTrue(yield* fs.exists(path.join(compiled, "build/Release/conpty/conpty.dll")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("bundle minify", () => {
  it("keeps function and class names", () => {
    assert.deepStrictEqual(BUNDLE_MINIFY.compress.keepNames, { function: true, class: true });
    assert.deepStrictEqual(BUNDLE_MINIFY.mangle.keepNames, { function: true, class: true });
  });

  it.effect("keeps names in real minified output", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "studio-bundle-minify-" });
      yield* fs.writeFileString(
        path.join(root, "entry.ts"),
        [
          "class StartupError extends Error {}",
          "function loadSettings() { return 1; }",
          "const readToken = () => 2;",
          "export const names = [StartupError.name, loadSettings.name, readToken.name,",
          "  new StartupError().constructor.name];",
          'export const label = "kept";',
        ].join("\n"),
      );
      yield* Effect.promise(() =>
        build({
          config: false,
          cwd: root,
          entry: ["entry.ts"],
          format: "cjs",
          outDir: "out",
          dts: false,
          tsconfig: false,
          logLevel: "silent",
          minify: BUNDLE_MINIFY,
        }),
      );
      const outFile = (yield* fs.readDirectory(path.join(root, "out"))).find((file) =>
        /\.c?js$/.test(file),
      );
      assert.isDefined(outFile);
      const source = yield* fs.readFileString(path.join(root, "out", outFile!));
      assert.notInclude(source, "\n  ");
      const module = { exports: {} as { names?: ReadonlyArray<string>; label?: string } };
      NodeVM.runInNewContext(source, { module, exports: module.exports, Error });
      assert.deepStrictEqual(module.exports.names, [
        "StartupError",
        "loadSettings",
        "readToken",
        "StartupError",
      ]);
      assert.strictEqual(module.exports.label, "kept");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("reads a minified chunk's modules from its source map for the inlined-package scan", () => {
    const map = JSON.stringify({
      version: 3,
      sources: [
        "../../../node_modules/.pnpm/effect@4.0.0/node_modules/effect/dist/Effect.js",
        "../../../node_modules/.pnpm/node-pty@1.2.0/node_modules/node-pty/lib/index.js",
        "../src/bin.ts",
      ],
      mappings: "",
    });
    const scan = findInlinedExternalPackages(moduleMarkersFromSourceMap(map));
    assert.strictEqual(scan.regionCount, 3);
    assert.include(scan.inlinedPackages, "effect");
    assert.deepStrictEqual(scan.inlined, ["node-pty"]);
    assert.strictEqual(moduleMarkersFromSourceMap("not json"), "");
    assert.strictEqual(findInlinedExternalPackages("const a=1;export{a};").regionCount, 0);
  });
});
