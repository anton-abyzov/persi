// @effect-diagnostics nodeBuiltinImport:off - Read once, before the CLI's module graph loads.
import * as NodeSea from "node:sea";

import {
  cliNameForText,
  isStudioCliName,
  STUDIO_CLI_NAMES,
  type StudioCliName,
} from "@specweave-studio/shared/cliNames";
import { localCliName } from "@specweave-studio/shared/installedCli";

export { isStudioCliName, STUDIO_CLI_NAMES, type StudioCliName };

/** The CLI name `entry` was started under, when its own path says so. */
const nameFromEntry = (entry: string | undefined): StudioCliName | undefined => {
  const base = entry
    ?.split(/[\\/]/)
    .pop()
    ?.replace(/\.(?:[cm]?js|exe|cmd)$/i, "");
  if (isStudioCliName(base)) return base;
  // `node <prefix>/node_modules/<package>/bin.mjs`, also how an npm shim on Windows starts it:
  // the typed name is lost, and each package ships a command with its own name.
  const npmPackage = /[\\/]node_modules[\\/](persi|specwithcode)[\\/]bin\.mjs$/.exec(
    entry ?? "",
  )?.[1];
  return isStudioCliName(npmPackage) ? npmPackage : undefined;
};

/**
 * The name the user ran, or undefined when nothing says.
 *
 * `env` is STUDIO_CLI_NAME. Every launcher that runs `bin.mjs` sets it from its own name, and the
 * entry is then `bin.mjs`, which names nothing. An npm bin is a link straight to `bin.mjs`: it
 * sets nothing, so the variable it sees was inherited from an outer command (a shell inside a
 * Persi thread has the server's), and the link's own name is the true one. So the entry wins.
 *
 * The exception is the single executable, whose file is always called `specweave-studio`: there
 * that name says nothing and the variable wins.
 */
export const invokedCliName = (input: {
  readonly env?: string | undefined;
  readonly argv1?: string | undefined;
  readonly executable?: boolean | undefined;
}): StudioCliName | undefined => {
  const entry = nameFromEntry(input.argv1);
  if (entry !== undefined && !(input.executable && entry === "specweave-studio")) return entry;
  return isStudioCliName(input.env) ? input.env : entry;
};

/** What this process was started as. A single executable sees the shell's spelling in argv0. */
const processInput = () => {
  const executable = NodeSea.isSea();
  return {
    env: process.env["STUDIO_CLI_NAME"],
    argv1: executable ? process.argv0 : process.argv[1],
    executable,
  };
};

/**
 * Puts the name this process was run as in STUDIO_CLI_NAME, replacing one inherited from an outer
 * command, so every message, lookup and child process sees the right one. Runs first in bin.ts.
 */
export const adoptInvokedCliName = (): void => {
  const name = invokedCliName(processInput());
  if (name !== undefined) process.env["STUDIO_CLI_NAME"] = name;
};

/**
 * The name for a server's messages and for the agents it starts. A background service runs a
 * launcher that is always called `specweave-studio`, whatever the person installed, so that name
 * is only used when it is really a command here.
 */
export const serverCliName = (
  typed: StudioCliName | undefined,
  installed: () => StudioCliName = localCliName,
): StudioCliName => (typed !== undefined && typed !== "specweave-studio" ? typed : installed());

/** Runs once the server has read the person's PATH. */
export const adoptServerCliName = (): void => {
  process.env["STUDIO_CLI_NAME"] = serverCliName(invokedCliName(processInput()));
};

/** The name to print in a command for this machine. */
export const currentCliName: () => StudioCliName = cliNameForText;

/**
 * The name to print in a command meant for another machine. That machine may run a release
 * from before `persi` existed, so a line typed as `persi` names `specwithcode` there; the two
 * older names exist on every release.
 */
export const crossMachineCliName = (name: string): string =>
  name === "persi" ? "specwithcode" : name;
