// @effect-diagnostics nodeBuiltinImport:off - A few synchronous reads while a message is built.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DEFAULT_CLI_NAME, type StudioCliName } from "./cliNames.ts";

/** Newest first: a machine with several shows the current one. */
const PREFERRED_NAMES: ReadonlyArray<StudioCliName> = ["persi", "specwithcode", "specweave-studio"];
/** Launchers are a few lines; anything larger under one of our names is another program. */
const MAX_LAUNCHER_BYTES = 64 * 1024;

/** Our npm packages; `bin.mjs` alone is a name any package can use. */
const NPM_PACKAGES: ReadonlyArray<unknown> = ["persi", "specwithcode", "specweave-studio"];

const isOurPackage = (directory: string): boolean => {
  const manifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(directory, "package.json"), "utf8"),
  ) as { readonly name?: unknown } | null;
  return NPM_PACKAGES.includes(manifest?.name);
};

/**
 * What our launchers contain. The desktop app's AppImage and Windows launchers only start the app's
 * own shim, so they carry its marker instead (apps/desktop/src/cli/commandLineTool.ts).
 */
const LAUNCHER_TEXT = /STUDIO_CLI_NAME|specweave-studio|specwithcode-desktop-(?:launcher|shim) /;

/**
 * Whether `file` runs our CLI. Another program can own the name `persi`, and the installers
 * leave it alone, so a name on PATH is not enough.
 */
const runsOurCli = (file: string): boolean => {
  try {
    const real = NodeFS.realpathSync(file);
    const info = NodeFS.statSync(real);
    if (!info.isFile()) return false;
    const base = NodePath.basename(real).toLowerCase();
    // An npm bin links to its package's bin.mjs; an older install links to the release executable.
    if (base === "bin.mjs") return isOurPackage(NodePath.dirname(real));
    if (base === "specweave-studio" || base === "specweave-studio.exe") return true;
    if (info.size > MAX_LAUNCHER_BYTES) return false;
    return LAUNCHER_TEXT.test(NodeFS.readFileSync(real, "utf8"));
  } catch {
    return false;
  }
};

export interface InstalledCliInput {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly execPath?: string;
  readonly platform?: NodeJS.Platform;
}

/**
 * The command name a person or an agent on this machine can run, or undefined when none is
 * installed. PATH comes first. A service and a desktop app often start with a short PATH, so the
 * folder of the running Node.js (where npm puts global commands) and `~/.local/bin` follow.
 */
export const installedCliName = (input: InstalledCliInput = {}): StudioCliName | undefined => {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const windows = platform === "win32";
  const pathValue = env["PATH"] ?? env["Path"] ?? "";
  // Windows runs the first match in PATHEXT order, so persi.exe hides a persi.cmd beside it.
  const extensions = windows
    ? (env["PATHEXT"] || ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean)
    : [""];
  const onPath = pathValue
    .split(windows ? ";" : ":")
    .filter((directory) => directory.trim() !== "" && NodePath.isAbsolute(directory));
  const beside = [
    NodePath.dirname(input.execPath ?? process.execPath),
    NodePath.join(input.homeDir ?? NodeOS.homedir(), ".local", "bin"),
  ];
  // Names that run another program here. Our copy in a later folder would not be the one that runs.
  const taken = new Set<StudioCliName>();
  for (const directories of [onPath, beside]) {
    for (const name of PREFERRED_NAMES) {
      if (taken.has(name)) continue;
      for (const directory of directories) {
        // The first entry is the one a shell runs; another program there hides ours.
        const found = extensions
          .map((extension) => NodePath.join(directory, name + extension))
          .find((file) => NodeFS.existsSync(file));
        if (found === undefined) continue;
        if (runsOurCli(found)) return name;
        taken.add(name);
        break;
      }
    }
  }
  return undefined;
};

/** `installedCliName`, or the default when no command is installed here. */
export const localCliName = (input?: InstalledCliInput): StudioCliName =>
  installedCliName(input) ?? DEFAULT_CLI_NAME;
