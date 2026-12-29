// @effect-diagnostics nodeBuiltinImport:off -- Decided before Electron is ready, outside the Effect runtime.
import * as NodePath from "node:path";

import {
  ACCOUNT_HOME_MARKER_ENV,
  accountHome,
  accountOfHome,
  isAccountHomeId,
  MAIN_ACCOUNT_ID,
} from "@specweave-studio/shared/accountHomes";

/**
 * An extra account runs as a second process of this app, started by the first one (the hub)
 * with these variables and an IPC pipe. Without all of them the process must not run: it
 * would open the main account's home and profile.
 */
export const ACCOUNT_ID_ENV = "STUDIO_ACCOUNT_ID";
/** Set when the account opens on screen by itself instead of waiting for a switch. */
export const ACCOUNT_SHOWN_ENV = "STUDIO_ACCOUNT_SHOWN";
/** The profile whose look and language a new account starts with. */
export const ACCOUNT_LOOK_PROFILE_ENV = "STUDIO_ACCOUNT_LOOK_PROFILE";
/** Exit code that asks the hub to start this account again. */
export const ACCOUNT_RELAUNCH_EXIT_CODE = 75;

/**
 * The hub's own values of what an account's environment replaces, as JSON. A program started
 * with that environment (a browser opened from the account, a terminal of it) can then open
 * the app as the main account instead of being refused.
 */
export const ACCOUNT_HUB_ENV = "STUDIO_ACCOUNT_HUB_ENV";
const REPLACED_ENV = [
  "STUDIO_HOME",
  "STUDIO_PORT",
  "SPECWITHCODE_DISABLE_AUTO_UPDATE",
  "SPECWITHCODE_TERMINAL_PATH",
] as const;

export type AccountProcessRole =
  /** `env` lists what to set (or, when undefined, remove) before anything reads it. */
  | {
      readonly role: "hub";
      readonly env?: Readonly<Record<string, string | undefined>>;
    }
  | { readonly role: "child"; readonly id: string; readonly home: string }
  | { readonly role: "refused"; readonly reason: string };

export function resolveAccountProcessRole(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly hasPipe: boolean;
}): AccountProcessRole {
  const id = input.env[ACCOUNT_ID_ENV]?.trim() ?? "";
  const refused = (reason: string) => ({ role: "refused", reason }) as const;
  if (id === "") {
    // Started from a terminal of an extra account: it would open that account's home with the
    // main account's profile, beside the process that owns the home.
    const home = input.env.STUDIO_HOME?.trim();
    if (home === undefined || home === "" || accountOfHome(home).id === MAIN_ACCOUNT_ID) {
      return { role: "hub" };
    }
    const env = hubEnvironment(input.env[ACCOUNT_HUB_ENV]);
    return env === null ? refused("the home belongs to an extra account") : { role: "hub", env };
  }
  if (!isAccountHomeId(id)) return refused("invalid account id");
  const home = input.env.STUDIO_HOME?.trim() ?? "";
  if (!NodePath.isAbsolute(home)) return refused("no home for the account");
  const resolved = NodePath.resolve(home);
  if (accountOfHome(resolved).id !== id) return refused("the home is not this account's");
  if (!input.hasPipe) return refused("not started by the main account");
  return { role: "child", id, home: resolved };
}

/** The hub's values back, the account's marker gone. Null when the record cannot be read. */
function hubEnvironment(
  record: string | undefined,
): Readonly<Record<string, string | undefined>> | null {
  if (record === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(record);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const saved = value as Record<string, unknown>;
  const env: Record<string, string | undefined> = {
    [ACCOUNT_HOME_MARKER_ENV]: undefined,
    [ACCOUNT_HUB_ENV]: undefined,
  };
  for (const name of REPLACED_ENV) {
    const kept = saved[name];
    env[name] = typeof kept === "string" ? kept : undefined;
  }
  return env;
}

/** Electron's profile of an extra account. Never falls back to the main account's. */
export const accountProfilePath = (home: string): string => NodePath.join(home, "electron");

/** What the hub must not pass on: they name its own home, port, pages or window identity. */
const HUB_ONLY_ENV = [
  "STUDIO_PORT",
  "STUDIO_HOME",
  "STUDIO_DESKTOP_APP_USER_MODEL_ID",
  "STUDIO_DESKTOP_LAN_HOST",
  "STUDIO_DESKTOP_HTTPS_ENDPOINTS",
  "NODE_CHANNEL_FD",
  "NODE_CHANNEL_SERIALIZATION_MODE",
  "ELECTRON_RUN_AS_NODE",
] as const;

export function accountChildEnv(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly id: string;
  readonly baseDir: string;
  readonly port: number;
  readonly shown: boolean;
  readonly lookProfile: string;
}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...input.env };
  for (const name of HUB_ONLY_ENV) delete env[name];
  const hub = Object.fromEntries(
    REPLACED_ENV.flatMap((name) => {
      const value = input.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  return {
    ...env,
    [ACCOUNT_HUB_ENV]: JSON.stringify(hub),
    [ACCOUNT_ID_ENV]: input.id,
    [ACCOUNT_HOME_MARKER_ENV]: input.id,
    [ACCOUNT_SHOWN_ENV]: input.shown ? "1" : undefined,
    [ACCOUNT_LOOK_PROFILE_ENV]: input.lookProfile,
    STUDIO_HOME: accountHome(input.baseDir, input.id),
    STUDIO_PORT: String(input.port),
    // The hub updates the app and owns the terminal command for all accounts.
    SPECWITHCODE_DISABLE_AUTO_UPDATE: "1",
    SPECWITHCODE_TERMINAL_PATH: "off",
  };
}
