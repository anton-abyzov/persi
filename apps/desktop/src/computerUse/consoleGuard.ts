/**
 * The console guard in front of every agent computer-use action (1715): one
 * `ioreg` read (about 15 ms) for the lock and secure keyboard entry, plus the
 * same lock events screen sharing watches. People controlling the Mac through
 * screen sharing take another path and are never held by it.
 *
 * @module consoleGuard
 */
// @effect-diagnostics nodeBuiltinImport:off -- the probes run macOS tools as child processes of the app.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import type { ComputerUseAction } from "@specweave-studio/contracts";
import * as Electron from "electron";

import { makeLockWatch } from "../screenShare/screenCapture.logic.ts";
import {
  type ConsoleState,
  consoleLocked,
  consoleRefusal,
  parseConsoleState,
} from "./consoleGuard.logic.ts";

const PROBE_TIMEOUT_MS = 2_000;

const run = (file: string, args: ReadonlyArray<string>) =>
  new Promise<string | undefined>((resolve) => {
    NodeChildProcess.execFile(
      file,
      [...args],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    );
  });

const UNKNOWN: ConsoleState = { locked: undefined, secureInputPid: undefined };

/** The console now; unknown fields when `ioreg` cannot be read. */
export const readConsoleState = async (): Promise<ConsoleState> => {
  const out = await run("/usr/sbin/ioreg", ["-l", "-w", "0", "-d", "1"]);
  return out === undefined ? UNKNOWN : parseConsoleState(out);
};

const processName = async (pid: number) => {
  const out = (await run("/bin/ps", ["-p", String(pid), "-o", "comm="]))?.trim();
  return out === undefined || out.length === 0 ? undefined : NodePath.basename(out);
};

/**
 * Starts watching lock events and returns the check: the refusal for an
 * action, or null. Call `dispose` when computer use is torn down.
 */
export const makeConsoleGuard = () => {
  const lock = makeLockWatch(() => Electron.powerMonitor.getSystemIdleState(24 * 60 * 60));
  Electron.powerMonitor.on("lock-screen", lock.onLock);
  Electron.powerMonitor.on("unlock-screen", lock.onUnlock);
  return {
    check: async (action: ComputerUseAction): Promise<string | null> => {
      if (
        action.kind === "status" ||
        action.kind === "appInfo" ||
        action.kind === "appAt" ||
        action.kind === "appWindow"
      )
        return null;
      const state = await readConsoleState();
      const app =
        state.secureInputPid === undefined ? undefined : await processName(state.secureInputPid);
      return consoleRefusal(action.kind, state, lock.state(), app);
    },
    /** Whether the Mac is locked now, for the read-only readiness status. */
    locked: async (): Promise<boolean | undefined> =>
      consoleLocked(await readConsoleState(), lock.state()),
    dispose: () => {
      Electron.powerMonitor.removeListener("lock-screen", lock.onLock);
      Electron.powerMonitor.removeListener("unlock-screen", lock.onUnlock);
    },
  };
};
