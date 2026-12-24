// @effect-diagnostics nodeBuiltinImport:off - the system's boot time, read once per check.
/**
 * Whether a pid a file recorded still names the process that wrote it.
 *
 * A pid alone is not enough: after a crash or a reboot another process can
 * take it, and a check that only signals the pid would then refuse forever.
 * Each record also says when its process wrote it (`startedAt`), so a process
 * that started after that moment is someone else.
 *
 * @module processIdentity
 */
import * as NodeOS from "node:os";

import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";

import { windowsPowerShellPath } from "../process/windowsSystemTools.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";

/** `ps -o lstart` has one-second resolution. */
const START_SLACK_MS = 2_000;
const PS_TIMEOUT_MS = 2_000;
/** PowerShell can take seconds to start on a busy or freshly booted computer. */
const POWERSHELL_TIMEOUT_MS = 8_000;
/** Boot time is derived from the wall clock, which a time sync can move a little. */
const BOOT_SLACK_MS = 60_000;

/** The command that prints when `pid` started: `ps` where it exists, PowerShell on Windows. */
export function startTimeCommand(
  pid: number,
  platform: NodeJS.Platform,
): { readonly file: string; readonly args: ReadonlyArray<string>; readonly timeoutMs: number } {
  if (platform === "win32") {
    return {
      file: windowsPowerShellPath(),
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `[DateTimeOffset]::new((Get-Process -Id ${String(pid)} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`,
      ],
      timeoutMs: POWERSHELL_TIMEOUT_MS,
    };
  }
  return { file: "ps", args: ["-o", "lstart=", "-p", String(pid)], timeoutMs: PS_TIMEOUT_MS };
}

/** Epoch ms from the command's output: a number from PowerShell, a date from `ps`. */
export function parseStartTime(output: string): number | null {
  const text = output.trim();
  const startedAt = /^\d+$/u.test(text) ? Number(text) : Date.parse(text);
  return Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null;
}

/** When `pid` started (epoch ms), or null where it cannot be told. */
export const processStartedAtMs = (pid: number): Effect.Effect<number | null> =>
  Effect.flatMap(HostProcessPlatform, (platform) =>
    Effect.tryPromise(async () => {
      // The pid becomes part of a command line.
      if (!Number.isInteger(pid) || pid <= 0) return null;
      const { execFile } = await import("node:child_process");
      const command = startTimeCommand(pid, platform);
      const output = await new Promise<string>((resolve, reject) => {
        execFile(
          command.file,
          [...command.args],
          {
            timeout: command.timeoutMs,
            windowsHide: true,
            env: { ...process.env, LC_ALL: "C", LANG: "C" },
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
      });
      return parseStartTime(output);
    }),
  ).pipe(Effect.orElseSucceed(() => null));

export type RecordedProcess = "running" | "stale" | "gone";

/**
 * The answer for a live pid. A record written before this boot names some
 * other process whatever its start time, so a crash's record cannot refuse
 * past a restart even where the start time cannot be read.
 */
export function liveRecordedProcess(input: {
  readonly recordedAtMs: number;
  readonly startedAtMs: number | null;
  readonly bootedAtMs: number;
  readonly unknownStart: "running" | "stale";
}): Exclude<RecordedProcess, "gone"> {
  if (input.startedAtMs !== null) {
    return input.startedAtMs > input.recordedAtMs + START_SLACK_MS ? "stale" : "running";
  }
  return input.recordedAtMs < input.bootedAtMs - BOOT_SLACK_MS ? "stale" : input.unknownStart;
}

/**
 * `gone` when no process has the pid, `stale` when the process with that pid
 * started after the record was written (so it did not write it), and
 * `running` otherwise. Where the start time cannot be read (a BusyBox `ps`, a
 * timeout) or the record has no readable time, the answer is `unknownStart`:
 * `running` (the default) for checks that would otherwise open or rewrite
 * under a live process, `stale` where a person asked to override the record.
 */
export const recordedProcess = (
  pid: number,
  recordedAt: string | null | undefined,
  unknownStart: "running" | "stale" = "running",
  /** False skips the start time, for a caller that confirms the process another way. */
  readStart = true,
): Effect.Effect<RecordedProcess> =>
  Effect.gen(function* () {
    if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return "gone";
    const recordedAtMs = typeof recordedAt === "string" ? Date.parse(recordedAt) : Number.NaN;
    if (!Number.isFinite(recordedAtMs)) return unknownStart;
    const startedAtMs = readStart ? yield* processStartedAtMs(pid) : null;
    // Wall clock, as `startedAt` and the process start time are.
    // @effect-diagnostics-next-line globalDateInEffect:off -- a test clock would date the boot wrongly.
    const bootedAtMs = yield* Effect.sync(() => Date.now() - NodeOS.uptime() * 1_000);
    return liveRecordedProcess({ recordedAtMs, startedAtMs, bootedAtMs, unknownStart });
  });
