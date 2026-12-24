// @effect-diagnostics globalTimers:off globalDate:off -- Plain timers and clock for a plain class, outside any Effect fiber.
/** What the Settings client reaches on the machine itself (2018): two files, the socket, pkexec and sudo. */
// @effect-diagnostics-next-line nodeBuiltinImport:off - outside any Effect fiber, as the client is.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - outside any Effect fiber, as the client is.
import * as NodeFS from "node:fs";

import { openDesktopSocket } from "./desktopConnection.ts";
import type { ServiceSwitch, ServiceSwitchResult, SettingsClientDeps } from "./settingsClient.ts";

/** Shipped by the .deb. */
export const SCREEN_BROKER_PATH = "/usr/lib/specwithcode/persi-screen-broker";
const SCREEN_HOST_CONFIG_PATH = "/etc/persi/screen-host.conf";

const PKEXEC_DISMISSED = 126;
const PKEXEC_NOT_AUTHORIZED = 127;
/** Longer than a person needs for the password; the app then stops waiting. */
const SWITCH_TIMEOUT_MS = 5 * 60_000;
const SUDO_TIMEOUT_MS = 3_000;
const MAX_DETAIL = 500;

export type SpawnSwitch = (
  file: string,
  args: ReadonlyArray<string>,
) => Pick<NodeChildProcess.ChildProcess, "kill" | "on"> & {
  readonly stderr: Pick<NodeJS.ReadableStream, "on"> | null;
};

const spawnSwitch: SpawnSwitch = (file, args) =>
  NodeChildProcess.spawn(file, [...args], { shell: false, stdio: ["ignore", "ignore", "pipe"] });

/** Fixed arguments and no shell. `note` gets what a failure said, for the log. */
export const runServiceSwitch = (
  change: ServiceSwitch,
  note: (detail: string) => void,
  spawn: SpawnSwitch = spawnSwitch,
): Promise<ServiceSwitchResult> =>
  new Promise((resolve) => {
    let said = "";
    let finished = false;
    const finish = (result: ServiceSwitchResult, why: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (result !== "done") note(`${why} ${said}`.replace(/\s+/g, " ").trim());
      resolve(result);
    };
    const child = spawn("/usr/bin/pkexec", [
      "--disable-internal-agent",
      SCREEN_BROKER_PATH,
      change,
    ]);
    // Once it runs as root this user cannot end it, so nothing waits for its exit.
    const timer = setTimeout(() => {
      child.kill();
      finish("failed", "no answer in time.");
    }, SWITCH_TIMEOUT_MS);
    child.stderr?.on("data", (chunk: Buffer) => {
      said = `${said}${chunk.toString("utf8")}`.slice(0, MAX_DETAIL);
    });
    child.on("error", (error: Error) => finish("failed", error.message));
    child.on("close", (code: number | null) =>
      finish(
        code === 0
          ? "done"
          : code === PKEXEC_DISMISSED
            ? "cancelled"
            : code === PKEXEC_NOT_AUTHORIZED
              ? "not_allowed"
              : "failed",
        `exit ${code ?? "by a signal"}.`,
      ),
    );
  });

export type SpawnAgent = (
  file: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
) => Pick<NodeChildProcess.ChildProcess, "on" | "unref">;

const spawnAgent: SpawnAgent = (file, args, env) =>
  NodeChildProcess.spawn(file, [...args], { shell: false, detached: true, stdio: "ignore", env });

/**
 * Without it no prompt or banner can be drawn until the next sign-in. It outlives this app, and
 * starts it again to draw them, so it is told where the app is, as at sign-in.
 */
export const startAgent = (
  note: (detail: string) => void,
  spawn: SpawnAgent = spawnAgent,
): void => {
  const { ELECTRON_RUN_AS_NODE: _node, ...env } = process.env;
  const child = spawn(SCREEN_BROKER_PATH, ["agent", process.execPath], env);
  child.on("error", (error: Error) => note(`The session agent did not start: ${error.message}`));
  child.on("exit", (code: number | null) => {
    if (code !== 0) note(`The session agent ended: exit ${code ?? "by a signal"}.`);
  });
  child.unref();
};

/** Never prompts. Only for the warning in Settings; nothing is run through it. */
const passwordlessSudo = (): Promise<boolean> =>
  new Promise((resolve) => {
    NodeChildProcess.execFile(
      "/usr/bin/sudo",
      ["-n", "true"],
      { timeout: SUDO_TIMEOUT_MS },
      (error) => resolve(error === null),
    );
  });

export const systemSettingsDeps = (note: (detail: string) => void): SettingsClientDeps => ({
  installed: () => NodeFS.existsSync(SCREEN_BROKER_PATH),
  readConfig: () => {
    try {
      return NodeFS.readFileSync(SCREEN_HOST_CONFIG_PATH, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  uid: process.getuid?.() ?? -1,
  open: openDesktopSocket,
  runSwitch: (change) => runServiceSwitch(change, note),
  startAgent: () => startAgent(note),
  passwordlessSudo,
  now: () => Date.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
});
