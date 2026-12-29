// Which files a server bundle (bundle.mjs) carries for its target, and the check verify-bundle.mjs
// runs on the result.
//
// A Linux bundle runs only on its own target. The installers refuse musl (scripts/install.sh) and
// pick the archive by platform and arch (chooseCliArchive in packages/shared/src/cliRelease.ts), so
// a Linux archive keeps only its own glibc builds.
//
// The macOS archive has a second reader: release-npm.yml builds the npm package from it
// (npm-package.mjs), and that package declares os darwin and linux, cpu x64 and arm64, with no libc.
// So the macOS archive keeps the native builds for those four targets, on glibc and on musl, until
// the npm package gets an archive of its own. Pass --native-targets to bundle.mjs to narrow it.
//
// No archive keeps source maps: nothing reads them at run time (no --enable-source-maps, no
// source-map-support, no setSourceMapsEnabled), and the desktop app, the CLI archive and the npm
// package already ship without them.

export const BUNDLE_PLATFORMS = ["darwin", "linux"];
export const BUNDLE_ARCHS = ["arm64", "x64"];
const LIBCS = ["glibc", "musl"];
// The npm package's own os and cpu (npm-package.mjs).
const NPM_PACKAGE_TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];

/** One target: `{ platform, arch, libc }`, with libc null on macOS. */
export function parseNativeTarget(text) {
  const match = /^(darwin|linux)-(arm64|x64)(?:-(glibc|gnu|musl))?$/.exec(text.trim());
  if (!match) throw new Error(`Unsupported native target: ${text}`);
  const [, platform, arch, libc] = match;
  if (platform === "darwin") {
    if (libc) throw new Error(`macOS has no libc variant: ${text}`);
    return [{ platform, arch, libc: null }];
  }
  if (libc) return [{ platform, arch, libc: libc === "musl" ? "musl" : "glibc" }];
  return LIBCS.map((each) => ({ platform, arch, libc: each }));
}

/**
 * The native targets a bundle for `platform`-`arch` keeps. An explicit list (comma separated, for
 * example "darwin-arm64" or "linux-x64-glibc") wins; it must include the bundle's own target.
 */
export function bundleNativeTargets(platform, arch, explicit) {
  if (!BUNDLE_PLATFORMS.includes(platform) || !BUNDLE_ARCHS.includes(arch))
    throw new Error(`Unsupported bundle target: ${platform}-${arch}`);
  let targets;
  if (explicit) targets = explicit.split(",").filter(Boolean).flatMap(parseNativeTarget);
  else if (platform === "linux") targets = [{ platform, arch, libc: "glibc" }];
  else targets = NPM_PACKAGE_TARGETS.flatMap(parseNativeTarget);
  if (!targets.some((target) => target.platform === platform && target.arch === arch))
    throw new Error(`The native targets leave out the bundle's own target ${platform}-${arch}`);
  const seen = new Set();
  return targets.filter((target) => {
    const key = nativeTargetKey(target);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function nativeTargetKey(target) {
  return target.libc
    ? `${target.platform}-${target.arch}-${target.libc}`
    : `${target.platform}-${target.arch}`;
}

/** npm's os, cpu and libc fields: a value list, with "!name" to exclude. */
function fieldAllows(values, value) {
  if (!Array.isArray(values) || values.length === 0) return true;
  if (value === null) return true;
  if (values.includes(`!${value}`)) return false;
  const positive = values.filter((each) => !each.startsWith("!"));
  return positive.length === 0 || positive.includes(value);
}

/**
 * Whether a package with this package.json installs on any kept target, by npm's own rule. A
 * package without os, cpu or libc is not platform specific and always stays.
 */
export function packageFitsTargets(pkg, targets) {
  // A name that ends in -musl or -gnu says which libc the build links. It wins over the field:
  // @yuuang/ffi-rs-linux-x64-musl 1.3.2 declares libc glibc.
  const libcByName = /-musl$/.test(pkg.name ?? "")
    ? ["musl"]
    : /-gnu$/.test(pkg.name ?? "")
      ? ["glibc"]
      : pkg.libc;
  return targets.some(
    (target) =>
      fieldAllows(pkg.os, target.platform) &&
      fieldAllows(pkg.cpu, target.arch) &&
      // libc applies on Linux only; npm ignores it elsewhere.
      (target.platform !== "linux" || fieldAllows(libcByName, target.libc)),
  );
}

// The arch part may name several, as in prebuildify's `darwin-x64+arm64`.
const PREBUILD_DIR = /^(darwin|linux|win32|freebsd|openbsd|android|sunos|aix)-([a-z0-9+]+)/;

/**
 * Why a path inside a package is left out of the bundle, or null to keep it. `parts` are the path
 * segments below the package or bundle root, directories included.
 */
export function excludedPathReason(parts, targets) {
  const name = parts.at(-1) ?? "";
  if (name.endsWith(".map")) return "source map";
  // Windows debug symbols; no bundle target loads them.
  if (name.endsWith(".pdb")) return "debug symbols";
  for (let index = 1; index < parts.length; index++) {
    if (parts[index - 1] !== "prebuilds") continue;
    const match = PREBUILD_DIR.exec(parts[index]);
    if (!match) continue;
    const [, platform, arch] = match;
    const archs = arch.split("+");
    if (!targets.some((target) => target.platform === platform && archs.includes(target.arch)))
      return `prebuild for ${platform}-${arch}`;
  }
  // node-pty's ConPTY copies, loaded only on Windows (node-pty/lib/windowsPtyAgent.js). No bundle
  // targets Windows.
  const thirdParty = parts.indexOf("third_party");
  if (thirdParty >= 0 && parts[thirdParty + 1] === "conpty") return "Windows ConPTY";
  return null;
}

/**
 * The target's own native builds, which the server needs to start there: node-pty's prebuild
 * directory and one pnpm volume per napi package (bundle.mjs checks these before it archives).
 */
export function requiredNativeBuilds(platform, arch) {
  const gnu = platform === "linux" ? "-gnu" : "";
  return {
    prebuild: `node-pty/prebuilds/${platform}-${arch}`,
    volumePrefixes: [
      `@napi-rs+keyring-${platform}-${arch}${gnu}@`,
      `@yuuang+ffi-rs-${platform}-${arch}${gnu}@`,
      `@ff-labs+fff-bin-${platform}-${arch}${gnu}@`,
      `@cursor+sdk-${platform}-${arch}@`,
    ],
  };
}

/**
 * The files of a built bundle that it should not carry: source maps, debug symbols, prebuilds and
 * platform packages for another target. `files` are manifest entries ({ path, type }) and
 * `packages` maps a package directory (relative to the bundle) to its package.json.
 */
export function foreignBundleFiles({ files, packages, targets }) {
  const foreign = [];
  const unfit = [...packages]
    .filter(([, pkg]) => !packageFitsTargets(pkg, targets))
    .map(([dir]) => dir + "/");
  for (const entry of files) {
    if (entry.type !== "file") continue;
    const reason =
      excludedPathReason(entry.path.split("/"), targets) ??
      (unfit.some((dir) => entry.path.startsWith(dir)) ? "package for another target" : null);
    if (reason) foreign.push({ path: entry.path, reason });
  }
  return foreign;
}
