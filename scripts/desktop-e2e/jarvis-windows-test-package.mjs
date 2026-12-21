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
 *   node scripts/desktop-e2e/jarvis-windows-test-package.mjs manifest --app <unpacked app>
 *     --helper <persi-live-control.exe cargo built> --package <artifact folder>
 *     --commit <sha> --ref <ref> --version <version> --run <run URL>
 *
 * Checks the unpacked app before it is uploaded and fails on any difference: resources/jarvis holds
 * exactly the helper and its two libraries, the helper is the exe cargo built, each library has its
 * pinned SHA-256 (scripts/lib/windows-live-control.ts), and resources/app-update.yml is absent, so
 * the package has no update feed. Then it writes commit.txt and SHA256SUMS.txt into the artifact
 * folder: one `<sha256>  <path>` line for every file at the top of that folder and for every file
 * of the app as `app/<path>`, the layout jarvis-windows-test-package.ps1 checks on the PC.
 */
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
  helper,
  packageDir,
  commit,
  ref,
  version,
  run,
  pins = WINDOWS_LOCAL_SPEECH_PINS.x64.libraries,
}) {
  for (const [name, value] of Object.entries({
    app,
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
  const top = NodeFS.readdirSync(packageDir, { withFileTypes: true });
  const folders = top.filter((entry) => !entry.isFile()).map((entry) => entry.name);
  if (folders.length > 0)
    failures.push(`the artifact folder holds more than files: ${folders.join(", ")}`);
  const zips = top.filter((entry) => entry.isFile() && /^Persi-.+\.zip$/.test(entry.name));
  if (zips.length !== 1)
    failures.push(`the artifact folder holds ${zips.length} Persi-*.zip files, expected 1`);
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
  const sumsPath = NodePath.join(packageDir, SUMS_FILE);
  NodeFS.writeFileSync(sumsPath, `${lines.join("\n")}\n`);
  return {
    zip: zips[0].name,
    zipSha256: await sha256File(NodePath.join(packageDir, zips[0].name)),
    sumsSha256: await sha256File(sumsPath),
    checkerSha256: await sha256File(NodePath.join(packageDir, CHECKER_FILE)),
    appFiles: appFiles.length,
    appBytes: bytes,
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
  if (command === "manifest") {
    const summary = await writeManifest({
      app: option(rest, "app"),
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
    "Usage: jarvis-windows-test-package.mjs switch-on | manifest --app ... (see the header)",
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
