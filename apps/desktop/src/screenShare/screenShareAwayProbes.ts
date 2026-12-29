// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Local read-only macOS probes, outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  DesktopUpdateState,
  ScreenShareAwayReadiness,
  ScreenShareLocalState,
  StudioServiceUpdateState,
} from "@specweave-studio/contracts";

import { linuxAwayIo, readLinuxAwaySystem } from "./screenShareAwayLinux.ts";

type SystemRows = Pick<
  ScreenShareAwayReadiness,
  | "power"
  | "sleep"
  | "fileVault"
  | "installs"
  | "lockDelay"
  | "autoLogout"
  | "clamshell"
  | "restart"
  | "linux"
>;
type Read = (file: string, args: string[]) => Promise<string>;

const readCommand: Read = (file, args) =>
  new Promise((resolve, reject) => {
    // No shell, TTY, interactive input, privilege elevation or unbounded wait.
    const child = NodeChildProcess.execFile(
      file,
      args,
      {
        encoding: "utf8",
        timeout: 2500,
        maxBuffer: 64 * 1024,
        killSignal: "SIGKILL",
        env: { ...process.env, LC_ALL: "C" },
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
    );
    child.stdin?.end();
  });

const unknown = {
  power: "unknown",
  sleep: "unknown",
  fileVault: "unknown",
  installs: "unknown",
  lockDelay: "unknown",
  autoLogout: "unknown",
  clamshell: "unknown",
  restart: "unknown",
} as const;

export async function readAwaySystem(platform: NodeJS.Platform, read: Read): Promise<SystemRows> {
  if (platform !== "darwin") return unknown;
  const query = async (file: string, ...args: string[]) => {
    try {
      return (await read(file, args)).trim();
    } catch {
      return "";
    }
  };
  const [power, settings, vault, installs, password, delay, lid, globalLogout, userLogout] =
    await Promise.all([
      query("/usr/bin/pmset", "-g", "batt"),
      query("/usr/bin/pmset", "-g", "custom"),
      query("/usr/bin/fdesetup", "status"),
      query(
        "/usr/bin/defaults",
        "read",
        "/Library/Preferences/com.apple.SoftwareUpdate",
        "AutomaticallyInstallMacOSUpdates",
      ),
      query("/usr/bin/defaults", "read", "com.apple.screensaver", "askForPassword"),
      query("/usr/bin/defaults", "read", "com.apple.screensaver", "askForPasswordDelay"),
      query("/usr/sbin/ioreg", "-r", "-n", "IOPMrootDomain", "-d", "1"),
      query(
        "/usr/bin/defaults",
        "read",
        "/Library/Preferences/.GlobalPreferences",
        "com.apple.autologout.AutoLogOutDelay",
      ),
      query("/usr/bin/defaults", "read", "-g", "com.apple.autologout.AutoLogOutDelay"),
    ]);
  // Battery and UPS sections may come before or after AC. "displaysleep"
  // is safe and must not be mistaken for system sleep.
  const ac = settings.split(/^[ \t]*AC Power:[ \t]*$/m)[1]?.split(/^[ \t]*[^\n:]+:[ \t]*$/m)[0];
  const sleep = ac?.match(/^[ \t]*sleep[ \t]+(\d+)[ \t]*$/m)?.[1];
  const closed = lid.match(/"AppleClamshellState"\s*=\s*(Yes|No)\b/)?.[1];
  const logoutValues = [globalLogout, userLogout].filter((value) => /^\d+(?:\.\d+)?$/.test(value));
  return {
    // macOS has no documented sign, readable without rights, that a restart is waiting (2101).
    restart: "unknown",
    // Missing lid information is common on desktops. Never infer a closed lid.
    clamshell: closed === "Yes" ? "warn" : closed === "No" ? "pass" : "unknown",
    autoLogout: logoutValues.some((value) => Number(value) > 0)
      ? "fail"
      : logoutValues.length
        ? "pass"
        : "unknown",
    power: /Now drawing from 'AC Power'/.test(power)
      ? "pass"
      : /Now drawing from '(Battery|UPS) Power'/.test(power)
        ? "warn"
        : "unknown",
    sleep: sleep === undefined ? "unknown" : sleep === "0" ? "pass" : "fail",
    // A restart needs local pre-boot unlock. Never recommend disabling encryption.
    fileVault: /^FileVault is On\.?$/m.test(vault)
      ? "warn"
      : /^FileVault is Off\.?$/m.test(vault)
        ? "pass"
        : "unknown",
    installs: installs === "1" ? "warn" : installs === "0" ? "pass" : "unknown",
    lockDelay:
      password === "0"
        ? "fail"
        : password !== "1" || !/^\d+(\.\d+)?$/.test(delay)
          ? "unknown"
          : Number(delay) === 0
            ? "pass"
            : "warn",
  };
}

const readSystem = (platform: NodeJS.Platform): Promise<SystemRows> =>
  platform === "linux"
    ? readLinuxAwaySystem(linuxAwayIo(readCommand)).then((rows) => ({ ...unknown, ...rows }))
    : readAwaySystem(platform, readCommand);

let cached: { until: number; rows: Promise<SystemRows> } | undefined;
function systemRows(platform: NodeJS.Platform) {
  const now = Date.now();
  if (!cached || cached.until <= now || cached.until - now > 30_000)
    cached = { until: now + 30_000, rows: readSystem(platform) };
  return cached.rows;
}

type Update = ScreenShareAwayReadiness["app"];
function update(status: Update["status"], at?: string | null): Update {
  const since = at ? Date.parse(at) : NaN;
  return Number.isFinite(since) ? { status, since } : { status };
}

type App = Pick<DesktopUpdateState, "status" | "checkedAt" | "swapGate" | "lastInstallFailure">;
type Service = Pick<
  StudioServiceUpdateState,
  "status" | "checkedAt" | "updatedAt" | "pendingInstall" | "lastInstall"
>;

export function awayAppUpdate(app?: App): Update {
  if (!app) return update("unknown");
  if (app.status === "error") return update("failed", app.checkedAt);
  if (app.status === "up-to-date") return update("current", app.checkedAt);
  if (app.lastInstallFailure) return update("failed", app.lastInstallFailure.at);
  if (app.swapGate?.gate === "closed" && app.swapGate.serviceStatus === "waiting-for-quiet")
    return update("waiting", app.checkedAt);
  if (
    app.swapGate?.gate === "closed" ||
    app.status === "disabled" ||
    app.status === "available" ||
    app.status === "downloaded"
  )
    return update("held", app.checkedAt);
  return update("unknown");
}

/**
 * 2101: a Linux service has no updater of its own. One of the app's version stands as the app does;
 * one of another version waits for a person.
 */
export function awayLinuxServiceUpdate(app: Update, appVersion: string, service?: string): Update {
  if (service === undefined) return update("unknown");
  return { status: service === appVersion ? app.status : "held", version: service };
}

export function awayServiceUpdate(read?: () => Service): Update {
  try {
    const service = read?.();
    if (!service) return update("unknown");
    const at = service.updatedAt ?? service.checkedAt;
    switch (service.status) {
      case "waiting-for-quiet":
        return update("waiting", service.pendingInstall?.requestedAt ?? at);
      case "error":
        return update(
          "failed",
          service.lastInstall?.result === "failed" ? service.lastInstall.at : at,
        );
      case "up-to-date":
      case "installed":
        return update("current", at);
      case "manual-required":
      case "disabled":
      case "available":
      case "downloaded":
        return update("held", at);
      default:
        return update("unknown");
    }
  } catch {
    return update("unknown");
  }
}

// Match the server's connect + nonblank machine check. Return neither names,
// approval IDs nor devices outside the host's current list of control grants.
export function linkedControls(text: string, grants: ScreenShareLocalState["controlGrants"]) {
  const file = JSON.parse(text);
  if (file?.version !== 1 || !Array.isArray(file.devices)) return undefined;
  const keys = new Set<string>();
  for (const device of file.devices) {
    if (typeof device?.kind === "string" && !["phone", "connect"].includes(device.kind)) continue;
    if (
      typeof device?.key !== "string" ||
      !["phone", "connect"].includes(device.kind) ||
      (device.machine !== undefined && typeof device.machine !== "string")
    )
      return undefined;
    if (device.kind === "connect" && device.machine?.trim()) keys.add(device.key);
  }
  return (grants ?? []).map((g) => g.thumbprint).filter((t) => keys.has("jkt:" + t));
}

export function loginItemCheck(read?: () => string | undefined): "pass" | "warn" | "unknown" {
  try {
    switch (read?.()) {
      case "enabled":
        return "pass";
      case "requires-approval":
      case "not-registered":
      case "not-found":
        return "warn";
      default:
        return "unknown";
    }
  } catch {
    return "unknown";
  }
}

export async function getAwayReadiness(
  state: ScreenShareLocalState,
  input: {
    platform: NodeJS.Platform;
    stateDir: string;
    loginItem?: () => string | undefined;
    helper?: boolean | undefined;
    app?: App | undefined;
    service?: () => Service;
  },
): Promise<ScreenShareAwayReadiness> {
  const [rows, linked] = await Promise.all([
    systemRows(input.platform),
    NodeFSP.readFile(NodePath.join(input.stateDir, "connect-devices.json"), "utf8")
      .then((text) => linkedControls(text, state.controlGrants))
      .catch(() => undefined),
  ]);
  return {
    ...rows,
    loginItem: loginItemCheck(input.loginItem),
    app: awayAppUpdate(input.app),
    service: awayServiceUpdate(input.service),
    ...(linked === undefined ? {} : { linked }),
    ...(input.helper === undefined || state.controlBlocked !== null
      ? {}
      : { helper: input.helper }),
  };
}
