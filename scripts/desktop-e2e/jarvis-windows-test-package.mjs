/**
 * Persi Jarvis on Windows, the CI test package for the parity run (increment 1954, T-20). Two steps
 * of the `test-package` job in .github/workflows/jarvis-windows.yml use it; how to start that job
 * and run the package is in scripts/desktop-e2e/jarvis-windows-test-package.md.
 *
 *   node scripts/desktop-e2e/jarvis-windows-test-package.mjs switch-on
 *
 * Turns the build switch on in the CI checkout: the one line
 * `export const LIVE_AGENT_WINDOWS: boolean = false;` of packages/shared/src/liveAgent/platform.ts
 * becomes `... = true;`. It fails and writes nothing when that line is missing or appears more
 * than once, and it refuses to run outside GitHub Actions, so the switch is never turned on in a
 * working copy someone commits from. The repository source keeps the switch off.
 *
 *   node scripts/desktop-e2e/jarvis-windows-test-package.mjs tests --bin <folder> --out <folder>
 *
 * Stages what Part A of the parity run needs on a PC that has Node but no Rust and no checkout of
 * the repository. `--bin` holds the test executables `cargo test --no-run` built (each
 * tests/desktop_*.rs file of the helper, and speech) and the compiled scratch window, each as
 * `<name>.exe`, and nothing else. `--out` must not exist yet. It gets `bin/<name>.exe`, the
 * self-test with every file it imports at the same relative path, and a package.json that makes
 * Node read those TypeScript files as modules. Then plain Node imports the staged self-test from
 * `--out`, so a missing import fails here, not on the PC.
 *
 *   node scripts/desktop-e2e/jarvis-windows-test-package.mjs manifest --app <unpacked app>
 *     --tests <staged tests> --helper <persi-live-control.exe cargo built>
 *     --package <artifact folder> --commit <sha> --ref <ref> --version <version> --run <run URL>
 *
 * Checks the unpacked app and the staged tests before they are uploaded and fails on any
 * difference: resources/jarvis holds exactly the helper and its two libraries, the helper is the exe
 * cargo built, each library has its pinned SHA-256 (scripts/lib/windows-live-control.ts),
 * resources/app-update.yml is absent, so the package has no update feed, and the tests folder holds
 * exactly what `tests` stages. Then it writes commit.txt and SHA256SUMS.txt into the artifact
 * folder: one `<sha256>  <path>` line for every file at the top of that folder, for every file of
 * the app as `app/<path>` and for every staged test file as `tests/<path>`, the layout
 * jarvis-windows-test-package.ps1 checks on the PC. The app and the tests are two zips, so the
 * tests never enter the app folder.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeURL from "node:url";

import {
  WINDOWS_LIVE_CONTROL_FILES,
  WINDOWS_LIVE_CONTROL_NAME,
  WINDOWS_LIVE_CONTROL_RESOURCE_DIRECTORY,
  WINDOWS_LOCAL_SPEECH_LIBRARIES,
  WINDOWS_LOCAL_SPEECH_PINS,
} from "../lib/windows-live-control.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);
export const PLATFORM_FILE = "packages/shared/src/liveAgent/platform.ts";
export const SWITCH_OFF = "export const LIVE_AGENT_WINDOWS: boolean = false;";
export const SWITCH_ON = "export const LIVE_AGENT_WINDOWS: boolean = true;";
const DECLARATION = /^\s*export\s+const\s+LIVE_AGENT_WINDOWS\b/;

/** The Windows executable of the packaged app (scripts/desktop-naming.ts keeps this name). */
export const APP_EXECUTABLE = "SpecWithCode.exe";
export const SUMS_FILE = "SHA256SUMS.txt";
export const COMMIT_FILE = "commit.txt";
/** The checker the PC runs; the run summary prints its SHA-256 so the PC can check it first. */
export const CHECKER_FILE = "jarvis-windows-test-package.ps1";
/** The zipped tests folder. It must not match `Persi-*.zip`, the app's zip. */
export const TESTS_ZIP = "jarvis-tests.zip";
/** The self-test the PC runs from the tests folder, at its path in the repository. */
export const SELFTEST_FILE = "scripts/desktop-e2e/jarvis-windows-selftest.mjs";
/** The scratch window of run plan A4, compiled from jarvis-windows-parity-scratch.cs. */
export const SCRATCH_EXECUTABLE = "persi-parity-scratch.exe";
/** Makes Node read the staged TypeScript files as modules, as packages/shared/package.json does. */
export const TESTS_PACKAGE_JSON = `${JSON.stringify({ private: true, type: "module" })}\n`;
const HELPER_TESTS = "native/live-control-windows/tests";

/**
 * The source with the switch turned on. Throws unless the source declares the switch exactly once,
 * as the exact off line (a trailing CR is kept).
 */
export function turnSwitchOn(source) {
  const lines = source.split("\n");
  const declarations = lines.filter((line) => DECLARATION.test(line));
  const off = lines.filter((line) => line.replace(/\r$/, "") === SWITCH_OFF);
  if (declarations.length !== 1 || off.length !== 1) {
    throw new Error(
      `${PLATFORM_FILE} must declare the switch once, as the line "${SWITCH_OFF}"; found ${declarations.length} declarations and ${off.length} such lines. Nothing was changed.`,
    );
  }
  const next = lines.map((line) =>
    line.replace(/\r$/, "") === SWITCH_OFF ? SWITCH_ON + (line.endsWith("\r") ? "\r" : "") : line,
  );
  const result = next.join("\n");
  const on = next.filter((line) => line.replace(/\r$/, "") === SWITCH_ON).length;
  const changed = next.filter((line, index) => line !== lines[index]).length;
  if (on !== 1 || changed !== 1 || next.length !== lines.length) {
    throw new Error(`Turning the switch on would change more than one line of ${PLATFORM_FILE}.`);
  }
  return result;
}

/** Edits `file` in place; only inside GitHub Actions. Returns the file it changed. */
export function switchOn({ file = NodePath.join(REPO_ROOT, PLATFORM_FILE), env }) {
  if (env.GITHUB_ACTIONS !== "true") {
    throw new Error(
      "switch-on runs only in a GitHub Actions checkout (GITHUB_ACTIONS=true): the repository keeps Persi Jarvis off on Windows. Nothing was changed.",
    );
  }
  const next = turnSwitchOn(NodeFS.readFileSync(file, "utf8"));
  NodeFS.writeFileSync(file, next);
  const written = NodeFS.readFileSync(file, "utf8").split("\n");
  if (written.filter((line) => line.replace(/\r$/, "") === SWITCH_ON).length !== 1) {
    throw new Error(`${file} does not read back with the switch on.`);
  }
  return file;
}

/**
 * The executables the tests folder carries under bin/: one per tests/desktop_*.rs file of the
 * helper, speech, and the scratch window. Sorted.
 */
export function testExecutables(root = REPO_ROOT) {
  const desktop = NodeFS.readdirSync(NodePath.join(root, HELPER_TESTS))
    .filter((name) => /^desktop_\w+\.rs$/.test(name))
    .map((name) => `${name.slice(0, -3)}.exe`);
  if (desktop.length === 0) throw new Error(`${HELPER_TESTS} holds no desktop_*.rs files.`);
  return [...desktop, "speech.exe", SCRATCH_EXECUTABLE].toSorted();
}

const STATIC_IMPORT =
  /^\s*(?:import|export)\s+(?:type\s+)?[\w$*\s{},]*?\bfrom\s*["']([^"']+)["']/gm;
const BARE_IMPORT = /^\s*import\s*["']([^"']+)["']/gm;
const DYNAMIC_IMPORT = /\bimport\(\s*["']([^"']+)["']\s*\)/g;

/**
 * `entry` and every file it imports, directly or not, as sorted `/`-separated paths relative to
 * `root`. Throws on an import of a package (the PC has no node_modules), on a file outside `root`
 * and on one that is missing. Only `node:` modules may be imported by name.
 */
export function importClosure(entry, root = REPO_ROOT) {
  const seen = new Set();
  const visit = (relative) => {
    if (seen.has(relative)) return;
    const file = NodePath.join(root, ...relative.split("/"));
    if (!NodeFS.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`${relative} is imported but missing.`);
    }
    seen.add(relative);
    const source = NodeFS.readFileSync(file, "utf8");
    for (const pattern of [STATIC_IMPORT, BARE_IMPORT, DYNAMIC_IMPORT]) {
      for (const [, specifier] of source.matchAll(pattern)) {
        if (specifier.startsWith("node:")) continue;
        if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
          throw new Error(
            `${relative} imports ${specifier}: the PC has no node_modules, so only node: modules and relative files may be imported.`,
          );
        }
        const target = NodePath.relative(root, NodePath.resolve(NodePath.dirname(file), specifier));
        if (target.startsWith("..") || NodePath.isAbsolute(target)) {
          throw new Error(`${relative} imports ${specifier}, outside the repository.`);
        }
        visit(target.split(NodePath.sep).join("/"));
      }
    }
  };
  visit(entry);
  return [...seen].toSorted();
}

/** Every file of the staged tests folder, as sorted `/`-separated relative paths. */
export function expectedTestFiles(root = REPO_ROOT) {
  return [
    ...testExecutables(root).map((name) => `bin/${name}`),
    ...importClosure(SELFTEST_FILE, root),
    "package.json",
  ].toSorted();
}

/**
 * The `tests` command described at the top. `root` is the repository the self-test and the list
 * of desktop tests come from; `node` runs the load check. Returns the staged files.
 */
export function stageTests({ bin, out, root = REPO_ROOT, node = process.execPath }) {
  for (const [name, value] of Object.entries({ bin, out })) {
    if (typeof value !== "string" || value.trim() === "") throw new Error(`tests needs --${name}.`);
  }
  if (NodeFS.existsSync(out))
    throw new Error(`${out} already exists; tests stages into a new folder.`);
  const want = testExecutables(root);
  const got = NodeFS.readdirSync(bin).toSorted();
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${bin} holds [${got.join(", ")}], expected [${want.join(", ")}].`);
  }
  NodeFS.mkdirSync(NodePath.join(out, "bin"), { recursive: true });
  for (const name of want) {
    NodeFS.copyFileSync(NodePath.join(bin, name), NodePath.join(out, "bin", name));
  }
  for (const relative of importClosure(SELFTEST_FILE, root)) {
    const target = NodePath.join(out, ...relative.split("/"));
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(root, ...relative.split("/")), target);
  }
  NodeFS.writeFileSync(NodePath.join(out, "package.json"), TESTS_PACKAGE_JSON);
  // Imports the staged self-test with plain Node from a folder with no node_modules, as on the PC.
  // Its main runs only when it is the script Node started, so the import runs nothing.
  const selftest = NodeURL.pathToFileURL(NodePath.join(out, ...SELFTEST_FILE.split("/"))).href;
  const loaded = NodeChildProcess.spawnSync(
    node,
    ["--input-type=module", "-e", `await import(${JSON.stringify(selftest)});`],
    { cwd: out, encoding: "utf8" },
  );
  if (loaded.status !== 0) {
    throw new Error(`The staged self-test does not load with plain Node:\n${loaded.stderr}`);
  }
  const staged = listFiles(out);
  const expected = expectedTestFiles(root);
  if (JSON.stringify(staged) !== JSON.stringify(expected)) {
    throw new Error(`Staged [${staged.join(", ")}], expected [${expected.join(", ")}].`);
  }
  return staged;
}

async function sha256File(file) {
  const hash = NodeCrypto.createHash("sha256");
  await NodeStreamPromises.pipeline(NodeFS.createReadStream(file), hash);
  return hash.digest("hex");
}

/** Every regular file below `root` as a sorted list of `/`-separated relative paths. */
function listFiles(root) {
  const files = [];
  const walk = (directory, prefix) => {
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(NodePath.join(directory, entry.name), relative);
      else if (entry.isFile()) files.push(relative);
      else
        throw new Error(
          `${relative} is neither a file nor a folder; the package lists files only.`,
        );
    }
  };
  walk(root, "");
  return files.toSorted();
}

/**
 * The checks and lists described at the top. `pins` defaults to the x64 library pins; tests pass
 * their own. Returns what the job summary prints.
 */
export async function writeManifest({
  app,
  tests,
  helper,
  packageDir,
  commit,
  ref,
  version,
  run,
  pins = WINDOWS_LOCAL_SPEECH_PINS.x64.libraries,
  root = REPO_ROOT,
}) {
  for (const [name, value] of Object.entries({
    app,
    tests,
    helper,
    packageDir,
    commit,
    ref,
    version,
    run,
  })) {
    if (typeof value !== "string" || value.trim() === "")
      throw new Error(`manifest needs --${name}.`);
  }
  if (!/^[0-9a-f]{40}$/.test(commit))
    throw new Error(`--commit must be a full commit id, not ${commit}.`);
  const failures = [];
  if (!NodeFS.statSync(NodePath.join(app, APP_EXECUTABLE), { throwIfNoEntry: false })?.isFile()) {
    failures.push(`${APP_EXECUTABLE} is missing from the app folder`);
  }
  const jarvisDir = NodePath.join(app, "resources", WINDOWS_LIVE_CONTROL_RESOURCE_DIRECTORY);
  const jarvis = NodeFS.existsSync(jarvisDir) ? NodeFS.readdirSync(jarvisDir).toSorted() : [];
  const expected = [...WINDOWS_LIVE_CONTROL_FILES].toSorted();
  if (JSON.stringify(jarvis) !== JSON.stringify(expected)) {
    failures.push(
      `resources/${WINDOWS_LIVE_CONTROL_RESOURCE_DIRECTORY} holds [${jarvis.join(", ")}], expected [${expected.join(", ")}]: the build did not stage Persi Jarvis with the switch on`,
    );
  }
  const helperSha = NodeFS.existsSync(NodePath.join(jarvisDir, WINDOWS_LIVE_CONTROL_NAME))
    ? await sha256File(NodePath.join(jarvisDir, WINDOWS_LIVE_CONTROL_NAME))
    : null;
  const builtSha = await sha256File(helper);
  if (helperSha !== null && helperSha !== builtSha) {
    failures.push(`the packaged helper (${helperSha}) is not the one cargo built (${builtSha})`);
  }
  for (const name of WINDOWS_LOCAL_SPEECH_LIBRARIES) {
    const file = NodePath.join(jarvisDir, name);
    if (!NodeFS.existsSync(file)) continue;
    const got = await sha256File(file);
    if (got !== pins[name]) failures.push(`${name} has SHA-256 ${got}, pinned ${pins[name]}`);
  }
  if (NodeFS.existsSync(NodePath.join(app, "resources", "app-update.yml"))) {
    failures.push("resources/app-update.yml is present: a test package must have no update feed");
  }
  const testFiles = NodeFS.existsSync(tests) ? listFiles(tests) : [];
  const expectedTests = expectedTestFiles(root);
  if (JSON.stringify(testFiles) !== JSON.stringify(expectedTests)) {
    const missing = expectedTests.filter((name) => !testFiles.includes(name));
    const extra = testFiles.filter((name) => !expectedTests.includes(name));
    failures.push(
      `the tests folder differs from what \`tests\` stages: missing [${missing.join(", ")}], extra [${extra.join(", ")}]`,
    );
  }
  const top = NodeFS.readdirSync(packageDir, { withFileTypes: true });
  const folders = top.filter((entry) => !entry.isFile()).map((entry) => entry.name);
  if (folders.length > 0)
    failures.push(`the artifact folder holds more than files: ${folders.join(", ")}`);
  const zips = top.filter((entry) => entry.isFile() && /^Persi-.+\.zip$/.test(entry.name));
  if (zips.length !== 1)
    failures.push(`the artifact folder holds ${zips.length} Persi-*.zip files, expected 1`);
  if (!top.some((entry) => entry.isFile() && entry.name === TESTS_ZIP))
    failures.push(`the artifact folder lacks ${TESTS_ZIP}, the tests Part A runs`);
  if (!top.some((entry) => entry.isFile() && entry.name === CHECKER_FILE))
    failures.push(`the artifact folder lacks ${CHECKER_FILE}, the check the PC runs`);
  if (failures.length > 0) {
    throw new Error(`The test package failed its checks:\n- ${failures.join("\n- ")}`);
  }

  NodeFS.writeFileSync(
    NodePath.join(packageDir, COMMIT_FILE),
    [
      "Persi Jarvis on Windows test package (increment 1954). Unsigned, never released or published.",
      `commit: ${commit}`,
      `ref: ${ref}`,
      `version: ${version}`,
      `run: ${run}`,
      "build switch: LIVE_AGENT_WINDOWS turned on in this run's checkout only; the repository source keeps it off",
      `helper: resources/${WINDOWS_LIVE_CONTROL_RESOURCE_DIRECTORY}/${WINDOWS_LIVE_CONTROL_NAME} sha256 ${builtSha}`,
      `tests: ${TESTS_ZIP}, ${testFiles.length} files: the desktop test executables, speech, the scratch window and the self-test`,
      "",
    ].join("\n"),
  );
  const lines = [];
  for (const name of listFiles(packageDir)) {
    if (name === SUMS_FILE) continue;
    lines.push(`${await sha256File(NodePath.join(packageDir, name))}  ${name}`);
  }
  const appFiles = listFiles(app);
  let bytes = 0;
  for (const name of appFiles) {
    const file = NodePath.join(app, ...name.split("/"));
    bytes += NodeFS.statSync(file).size;
    lines.push(`${await sha256File(file)}  app/${name}`);
  }
  for (const name of testFiles) {
    lines.push(`${await sha256File(NodePath.join(tests, ...name.split("/")))}  tests/${name}`);
  }
  const sumsPath = NodePath.join(packageDir, SUMS_FILE);
  NodeFS.writeFileSync(sumsPath, `${lines.join("\n")}\n`);
  return {
    zip: zips[0].name,
    zipSha256: await sha256File(NodePath.join(packageDir, zips[0].name)),
    sumsSha256: await sha256File(sumsPath),
    checkerSha256: await sha256File(NodePath.join(packageDir, CHECKER_FILE)),
    appFiles: appFiles.length,
    appBytes: bytes,
    testsZipSha256: await sha256File(NodePath.join(packageDir, TESTS_ZIP)),
    testFiles: testFiles.length,
    helperSha256: builtSha,
  };
}

function option(argv, name) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === "switch-on") {
    const file = switchOn({ env: process.env });
    console.log(`Persi Jarvis build switch turned on in ${file} (this checkout only).`);
    return;
  }
  if (command === "tests") {
    const staged = stageTests({ bin: option(rest, "bin"), out: option(rest, "out") });
    console.log(`Staged ${staged.length} test files: ${staged.join(", ")}`);
    return;
  }
  if (command === "manifest") {
    const summary = await writeManifest({
      app: option(rest, "app"),
      tests: option(rest, "tests"),
      helper: option(rest, "helper"),
      packageDir: option(rest, "package"),
      commit: option(rest, "commit"),
      ref: option(rest, "ref"),
      version: option(rest, "version"),
      run: option(rest, "run"),
    });
    console.log(JSON.stringify(summary));
    return;
  }
  throw new Error(
    "Usage: jarvis-windows-test-package.mjs switch-on | tests --bin ... | manifest --app ... (see the header)",
  );
}

if (
  process.argv[1] &&
  NodeURL.pathToFileURL(NodePath.resolve(process.argv[1])).href === import.meta.url
) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
