import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  bundleNativeTargets,
  excludedPathReason,
  foreignBundleFiles,
  nativeTargetKey,
  packageFitsTargets,
  parseNativeTarget,
  requiredNativeBuilds,
} from "./bundle-targets.mjs";

const keys = (targets) => targets.map(nativeTargetKey);
const NODE_PTY = "node-pty@1.2.0/node_modules/node-pty";

test("a Linux bundle keeps only its own glibc target", () => {
  assert.deepEqual(keys(bundleNativeTargets("linux", "x64")), ["linux-x64-glibc"]);
  assert.deepEqual(keys(bundleNativeTargets("linux", "arm64")), ["linux-arm64-glibc"]);
});

test("the macOS bundle keeps the npm package's targets until --native-targets narrows it", () => {
  assert.deepEqual(keys(bundleNativeTargets("darwin", "arm64")), [
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64-glibc",
    "linux-arm64-musl",
    "linux-x64-glibc",
    "linux-x64-musl",
  ]);
  assert.deepEqual(keys(bundleNativeTargets("darwin", "arm64", "darwin-arm64")), ["darwin-arm64"]);
  // The npm package's own os and cpu fields, which this default mirrors.
  const npmPackage = readFileSync(new URL("./npm-package.mjs", import.meta.url), "utf8");
  assert.match(npmPackage, /os: \["darwin", "linux"\],\s*cpu: \["x64", "arm64"\],/);
});

test("a target list must name the bundle's own target and known targets only", () => {
  assert.throws(() => bundleNativeTargets("darwin", "arm64", "linux-x64"), /own target/);
  assert.throws(() => bundleNativeTargets("win32", "x64"), /Unsupported bundle target/);
  assert.throws(() => parseNativeTarget("linux-ia32"), /Unsupported native target/);
  assert.throws(() => parseNativeTarget("darwin-arm64-musl"), /no libc/);
  assert.deepEqual(keys(parseNativeTarget("linux-x64-gnu")), ["linux-x64-glibc"]);
  assert.deepEqual(keys(bundleNativeTargets("linux", "x64", "linux-x64-gnu,linux-x64-glibc")), [
    "linux-x64-glibc",
  ]);
});

test("platform packages follow npm's os, cpu and libc rule", () => {
  const linuxX64 = bundleNativeTargets("linux", "x64");
  const fits = (pkg) => packageFitsTargets(pkg, linuxX64);
  assert.equal(fits({ name: "zod" }), true);
  assert.equal(fits({ os: ["linux"], cpu: ["x64"], libc: ["glibc"] }), true);
  assert.equal(fits({ os: ["linux"], cpu: ["x64"], libc: ["musl"] }), false);
  assert.equal(fits({ os: ["linux"], cpu: ["arm64"] }), false);
  assert.equal(fits({ os: ["darwin"], cpu: ["x64"] }), false);
  // @cursor/sdk-linux-x64 declares no libc; fff-node lists several systems.
  assert.equal(fits({ os: ["linux"], cpu: ["x64"] }), true);
  assert.equal(fits({ os: ["darwin", "linux", "win32"], cpu: ["x64", "arm64"] }), true);
  assert.equal(fits({ os: ["!win32"] }), true);
  assert.equal(fits({ os: ["!linux"] }), false);
  // The name's libc wins: @yuuang/ffi-rs-linux-x64-musl 1.3.2 declares glibc.
  const ffiMusl = { name: "@yuuang/ffi-rs-linux-x64-musl", os: ["linux"], cpu: ["x64"] };
  assert.equal(fits({ ...ffiMusl, libc: ["glibc"] }), false);
  assert.equal(fits({ name: "@libsql/linux-x64-gnu", os: ["linux"], cpu: ["x64"] }), true);
  assert.equal(fits({ name: "@libsql/linux-x64-musl", os: ["linux"], cpu: ["x64"] }), false);
  // libc applies on Linux only.
  const mac = bundleNativeTargets("darwin", "arm64", "darwin-arm64");
  assert.equal(packageFitsTargets({ os: ["darwin"], cpu: ["arm64"], libc: ["glibc"] }, mac), true);
});

test("source maps, debug symbols, ConPTY and other targets' prebuilds are left out", () => {
  const mac = bundleNativeTargets("darwin", "arm64", "darwin-arm64");
  const reason = (path) => excludedPathReason(path.split("/"), mac);
  assert.equal(reason("binCli-abc.mjs.map"), "source map");
  assert.equal(reason("client/assets/index.css.map"), "source map");
  assert.equal(reason("binCli-abc.mjs"), null);
  assert.equal(reason(`${NODE_PTY}/prebuilds/darwin-arm64/pty.node`), null);
  assert.equal(reason(`${NODE_PTY}/prebuilds/darwin-arm64/spawn-helper`), null);
  assert.equal(reason(`${NODE_PTY}/prebuilds/darwin-x64`), "prebuild for darwin-x64");
  // prebuildify's universal folder serves both archs.
  assert.equal(reason(`${NODE_PTY}/prebuilds/darwin-x64+arm64/pty.node`), null);
  assert.equal(reason(`${NODE_PTY}/prebuilds/linux-x64/pty.node`), "prebuild for linux-x64");
  assert.equal(reason(`${NODE_PTY}/prebuilds/win32-x64/conpty.node`), "prebuild for win32-x64");
  assert.equal(reason(`${NODE_PTY}/third_party/conpty`), "Windows ConPTY");
  assert.equal(reason(`${NODE_PTY}/build/Release/pty.pdb`), "debug symbols");
  assert.equal(reason(`${NODE_PTY}/lib/index.js`), null);
  // A folder that only looks like a target is kept.
  assert.equal(reason("client/assets/darwin-x64.svg"), null);
});

test("a built bundle is checked file by file", () => {
  const linux = bundleNativeTargets("linux", "x64");
  const volume = (name) => `node_modules/.pnpm/${name}@1.3.0/node_modules/@napi-rs/${name}`;
  const files = [
    { path: "bin.mjs", type: "file" },
    { path: "bin.mjs.map", type: "file" },
    { path: `node_modules/.pnpm/${NODE_PTY}/prebuilds/linux-x64/pty.node`, type: "file" },
    { path: `node_modules/.pnpm/${NODE_PTY}/prebuilds/darwin-arm64/pty.node`, type: "file" },
    { path: `${volume("keyring-linux-x64-gnu")}/keyring.node`, type: "file" },
    { path: `${volume("keyring-linux-x64-musl")}/keyring.node`, type: "file" },
    { path: "node_modules/zod", type: "symlink" },
  ];
  const packages = new Map([
    [volume("keyring-linux-x64-gnu"), { os: ["linux"], cpu: ["x64"], libc: ["glibc"] }],
    [volume("keyring-linux-x64-musl"), { os: ["linux"], cpu: ["x64"], libc: ["musl"] }],
  ]);
  assert.deepEqual(foreignBundleFiles({ files, packages, targets: linux }), [
    { path: "bin.mjs.map", reason: "source map" },
    {
      path: `node_modules/.pnpm/${NODE_PTY}/prebuilds/darwin-arm64/pty.node`,
      reason: "prebuild for darwin-arm64",
    },
    {
      path: `${volume("keyring-linux-x64-musl")}/keyring.node`,
      reason: "package for another target",
    },
  ]);
});

test("the required native builds name the gnu packages on Linux", () => {
  assert.deepEqual(requiredNativeBuilds("linux", "arm64"), {
    prebuild: "node-pty/prebuilds/linux-arm64",
    volumePrefixes: [
      "@napi-rs+keyring-linux-arm64-gnu@",
      "@yuuang+ffi-rs-linux-arm64-gnu@",
      "@ff-labs+fff-bin-linux-arm64-gnu@",
      "@cursor+sdk-linux-arm64@",
    ],
  });
  assert.equal(
    requiredNativeBuilds("darwin", "arm64").volumePrefixes[0],
    "@napi-rs+keyring-darwin-arm64@",
  );
});

test("bundle.mjs and verify-bundle.mjs apply the same rules", () => {
  const bundle = readFileSync(new URL("./bundle.mjs", import.meta.url), "utf8");
  const verify = readFileSync(new URL("./verify-bundle.mjs", import.meta.url), "utf8");
  assert.match(bundle, /bundleNativeTargets\(platform, arch, optional\("--native-targets", ""\)\)/);
  assert.match(bundle, /nativeTargets: nativeTargets\.map\(nativeTargetKey\)/);
  assert.match(bundle, /packageFitsTargets\(/);
  assert.match(bundle, /requiredNativeBuilds\(platform, arch\)/);
  assert.match(verify, /foreignBundleFiles\(/);
  assert.match(verify, /The bundle names no native targets/);
  assert.match(verify, /requiredNativeBuilds\(manifest\.platform, manifest\.arch\)/);
});
