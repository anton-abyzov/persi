/**
 * Files in the packaged app that no loader reads (increment 2102). Each list names the loader
 * that proves it. The plain globs (no leading "!") suit any packer: electron-builder `files`
 * takes them negated, @electron/asar and tar take them as ignore patterns.
 */

// Directories below node_modules that nothing loads.
const UNUSED_NODE_MODULES_DIRECTORIES = [
  // apps/server/src/provider/cursorSdk.ts loads @cursor/sdk through createRequire, so Node picks
  // the package's "require" condition (dist/cjs). dist/esm is the "import" condition and
  // dist/bundled the "bun" one; no code imports the SDK as a module.
  "@cursor/sdk/dist/esm",
  "@cursor/sdk/dist/bundled",
  // TypeScript's diagnostic translations. lib/typescript.js reads them only for the tsc
  // `--locale` option; extractTsTheme.ts only parses (createSourceFile).
  ...["cs", "de", "es", "fr", "it", "ja", "ko", "pl", "pt-br", "ru", "tr", "zh-cn", "zh-tw"].map(
    (locale) => `typescript-legacy/lib/${locale}`,
  ),
  // Zod's TypeScript sources and tests, reachable only through the "@zod/source" export
  // condition, which nothing sets.
  "zod/src",
] as const;

// Single files below node_modules that nothing loads.
const UNUSED_NODE_MODULES_FILES = [
  // The tsc and tsserver programs. lib/typescript.js requires none of them.
  "typescript-legacy/lib/_tsc.js",
  "typescript-legacy/lib/_tsserver.js",
  "typescript-legacy/lib/_typingsInstaller.js",
  "typescript-legacy/lib/watchGuard.js",
  // C headers, read only when an addon is compiled (node-addon-api, node-pty).
  "**/*.h",
] as const;

/** Unused files below node_modules, for every platform's app, sidecar or archive. */
export const UNUSED_NODE_MODULES_GLOBS: ReadonlyArray<string> = [
  ...UNUSED_NODE_MODULES_DIRECTORIES.flatMap((directory) => [
    `**/node_modules/${directory}`,
    `**/node_modules/${directory}/**`,
  ]),
  ...UNUSED_NODE_MODULES_FILES.map((file) => `**/node_modules/${file}`),
];

/** The same files as electron-builder `files` exclusions. */
export const UNUSED_NODE_MODULES_FILE_EXCLUSIONS: ReadonlyArray<string> = [
  ...UNUSED_NODE_MODULES_DIRECTORIES.flatMap((directory) => [
    `!**/node_modules/${directory}`,
    `!**/node_modules/${directory}/**/*`,
  ]),
  ...UNUSED_NODE_MODULES_FILES.map((file) => `!**/node_modules/${file}`),
];

/**
 * Staging copies of the resource monitor inside app.asar. The packaged app runs only
 * resources/resource-monitor (DesktopBackendConfiguration.ts resolveResourceMonitorPath) and
 * hands that path to the server, whose own candidates never point into apps/desktop.
 */
export const RESOURCE_MONITOR_STAGING_EXCLUSIONS = [
  "!apps/desktop/prod-resources/resource-monitor",
  "!apps/desktop/prod-resources/resource-monitor/**/*",
  "!apps/desktop/resources/resource-monitor",
  "!apps/desktop/resources/resource-monitor/**/*",
] as const;

/**
 * Platform packages of addons whose binary the build stages beside the loader
 * (stageKeyringNativeBinaries, stageClerkPasskeyNativeBinaries). The keyring loader requires
 * `./keyring.<target>.node` first and the passkey loader checks it with existsSync first, so
 * the package copy of the same file is never reached.
 */
const stagedAddonPackages = (platform: "darwin" | "linux" | "win32") => [
  `!**/node_modules/@napi-rs/keyring-${platform}-*/**/*`,
  ...(platform === "linux" ? [] : [`!**/node_modules/@clerk/electron-passkeys-${platform}-*/**/*`]),
];

export const MAC_STAGED_ADDON_EXCLUSIONS: ReadonlyArray<string> = stagedAddonPackages("darwin");

/**
 * The Linux app runs on glibc only (Electron links glibc). ffi-rs picks musl only when
 * process.report shows no glibc, which a glibc process never does. fff picks musl only when
 * `ldd --version` says musl, and its musl build needs an unversioned `libc.so`, which a glibc
 * loader cannot open, so on any machine this app runs on it was never usable.
 */
export const LINUX_NATIVE_EXCLUSIONS: ReadonlyArray<string> = [
  ...stagedAddonPackages("linux"),
  "!**/node_modules/@ff-labs/fff-bin-linux-*-musl/**/*",
  "!**/node_modules/@yuuang/ffi-rs-linux-*-musl/**/*",
];

// ffi-rs loads its ia32 build only when process.arch is "ia32"; Persi ships x64 and arm64.
const WINDOWS_IA32_FFI = "**/node_modules/@yuuang/ffi-rs-win32-ia32-msvc";

export const WINDOWS_FILE_EXCLUSIONS: ReadonlyArray<string> = [
  ...stagedAddonPackages("win32"),
  `!${WINDOWS_IA32_FFI}/**/*`,
];

/**
 * Unused files in the Windows server sidecar. node-pty loads conpty.node from
 * prebuilds/win32-<arch> (lib/utils.js loadNativeModule: build/Release first, which holds no
 * conpty.node in a prebuilt install) and conpty.dll from a conpty folder beside that module
 * (src/win/conpty.cc), so third_party/conpty, build/Release/conpty and other platforms'
 * prebuilds are never read. PDB files are debugger symbols.
 */
export function windowsServerUnusedGlobs(input: {
  /** True when node-pty was compiled here, so build/Release/conpty.node is the one loaded. */
  readonly nodePtyBuiltFromSource: boolean;
}): ReadonlyArray<string> {
  const pty = "**/node_modules/node-pty";
  return [
    ...UNUSED_NODE_MODULES_GLOBS,
    WINDOWS_IA32_FFI,
    `${WINDOWS_IA32_FFI}/**`,
    `${pty}/third_party/conpty`,
    `${pty}/third_party/conpty/**`,
    ...(input.nodePtyBuiltFromSource
      ? []
      : [`${pty}/build/Release/conpty`, `${pty}/build/Release/conpty/**`]),
    `${pty}/prebuilds/darwin-*`,
    `${pty}/prebuilds/darwin-*/**`,
    `${pty}/prebuilds/linux-*`,
    `${pty}/prebuilds/linux-*/**`,
    `${pty}/**/*.pdb`,
  ];
}

/** node-pty's compiled module in a source build; its presence keeps build/Release/conpty. */
export const NODE_PTY_SOURCE_BUILD_MODULE = "node_modules/node-pty/build/Release/conpty.node";
