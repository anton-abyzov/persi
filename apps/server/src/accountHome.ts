// @effect-diagnostics nodeBuiltinImport:off - small synchronous checks shared by the CLI and the server.
/**
 * Which Persi account's home this server runs (2005). Every account on the computer runs its own
 * server under the same OS user; the first account's home is the root, the others' are
 * `<root>/accounts/<id>`. Ids and paths come only from `@specweave-studio/shared/accountHomes`.
 *
 * @module accountHome
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  ACCOUNT_HOME_MARKER_ENV,
  MAIN_ACCOUNT_ID,
  accountListPath,
  accountOfHome,
  isAccountHomeId,
} from "@specweave-studio/shared/accountHomes";
import {
  LEGACY_STUDIO_HOME_DIRECTORY,
  STUDIO_HOME_DIRECTORY,
  studioRootDirectory,
} from "@specweave-studio/shared/studioIdentity";
import * as Schema from "effect/Schema";

/**
 * What every process an extra account's server starts must carry: the home, so the
 * `specweave-studio` CLI an agent runs reaches this account's server and not the main one's,
 * and the marker, so other homes' cleanup leaves the process alone. Empty for the main
 * account, so a one-account computer starts its processes exactly as before.
 */
export function accountHomeEnvironment(baseDir: string): Readonly<Record<string, string>> {
  const { id } = accountOfHome(baseDir);
  if (id === MAIN_ACCOUNT_ID) return {};
  return { STUDIO_HOME: baseDir, [ACCOUNT_HOME_MARKER_ENV]: id };
}

/**
 * Sets this server's own environment to its home before anything is spawned, so every child
 * inherits it. A marker the main account's server inherited (an app started from another
 * account's shell) is dropped: it would make the other home's sweep treat main's work as its own.
 */
export function applyAccountHomeEnvironment(
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const own = accountHomeEnvironment(baseDir);
  if (Object.keys(own).length === 0) delete env[ACCOUNT_HOME_MARKER_ENV];
  Object.assign(env, own);
}

/**
 * The account home `env` names, when its marker and STUDIO_HOME agree (as the server's own
 * environment does after applyAccountHomeEnvironment). For spawn sites that build a child
 * environment from scratch or drop `STUDIO_*` variables.
 */
export function inheritedAccountHomeEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): Readonly<Record<string, string>> {
  const id = env[ACCOUNT_HOME_MARKER_ENV];
  const home = env.STUDIO_HOME?.trim();
  if (id === undefined || !isAccountHomeId(id) || !home) return {};
  return accountOfHome(home).id === id ? accountHomeEnvironment(home) : {};
}

/** Written into the home of an installed background service, `<app root>/<identity>`. */
const SERVICE_RECEIPT = "installation.json";

const isStudioRootName = (name: string) =>
  name === STUDIO_HOME_DIRECTORY || name === LEGACY_STUDIO_HOME_DIRECTORY;

/**
 * The app's root when `baseDir` may be the installed service's home inside it. A service in an
 * unmigrated legacy root may sit beside the app's branded root, or the reverse, so below a
 * Persi root the app's own root is the one the app picks for the same user home.
 */
export const serviceAppRoot = (baseDir: string): string | null => {
  const { id, root } = accountOfHome(baseDir);
  if (id !== MAIN_ACCOUNT_ID || !NodeFS.existsSync(NodePath.join(root, SERVICE_RECEIPT))) {
    return null;
  }
  const parent = NodePath.dirname(root);
  return isStudioRootName(NodePath.basename(parent))
    ? studioRootDirectory(NodePath.dirname(parent))
    : parent;
};

/** `root` and the other Persi root beside it, when that one is a real folder and not a link. */
function rootsBeside(root: string): ReadonlyArray<string> {
  const name = NodePath.basename(root);
  if (!isStudioRootName(name)) return [root];
  const other = NodePath.join(
    NodePath.dirname(root),
    name === STUDIO_HOME_DIRECTORY ? LEGACY_STUDIO_HOME_DIRECTORY : STUDIO_HOME_DIRECTORY,
  );
  try {
    return NodeFS.lstatSync(other).isDirectory() ? [root, other] : [root];
  } catch {
    return [root];
  }
}

/** The homes of installed services inside the app's root, or the other Persi root beside it. */
export function serviceHomesIn(root: string): ReadonlyArray<string> {
  return rootsBeside(root).flatMap((folder) => {
    try {
      return NodeFS.readdirSync(folder)
        .map((name) => NodePath.join(folder, name))
        .filter((home) => NodeFS.existsSync(NodePath.join(home, SERVICE_RECEIPT)));
    } catch {
      return [];
    }
  });
}

/**
 * This home's account and the root its computer's accounts hang under. The main account's
 * server may be the installed background service, one folder below the root the desktop app
 * keeps `accounts/` in; the app's account list there tells it apart from any other parent.
 * Read on every use: the list appears when the first extra account is added.
 */
export function accountsOnComputer(baseDir: string): {
  readonly id: string;
  readonly root: string;
} {
  const own = accountOfHome(baseDir);
  if (NodeFS.existsSync(accountListPath(own.root))) return own;
  const appRoot = serviceAppRoot(baseDir);
  return appRoot !== null && NodeFS.existsSync(accountListPath(appRoot))
    ? { id: MAIN_ACCOUNT_ID, root: appRoot }
    : own;
}

/** Whether `baseDir` is an extra account's home rather than the first account's. */
export const isExtraAccountHome = (baseDir: string): boolean =>
  accountOfHome(baseDir).id !== MAIN_ACCOUNT_ID;

/** Why the background service, its launch agent and `installation.json` stay out of `baseDir`. */
export const extraAccountServiceRefusal = (baseDir: string): string =>
  `${baseDir} is the home of an extra Persi account, which the Persi app starts and stops itself. The background service runs only the first account on this computer, so nothing was installed or removed.`;

/** The background service was asked to install or uninstall for an extra account's home. */
export class ExtraAccountHomeServiceError extends Schema.TaggedError<ExtraAccountHomeServiceError>()(
  "ExtraAccountHomeServiceError",
  { baseDir: Schema.String },
) {
  override get message(): string {
    return extraAccountServiceRefusal(this.baseDir);
  }
}
