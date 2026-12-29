// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- a lock shared by separate processes: exclusive file creation, PIDs, signals and wall-clock waits, with no Effect runtime to share.
/**
 * The machine-wide heavy-check gate behind `specweave-studio checks run`.
 *
 * Full lint, typecheck and test suites use every core. Four agent threads
 * running them at once put a 16-core machine at a load of 54, so one runs at
 * a time, on the whole machine, whatever project or app instance asks.
 *
 * The lock is one file, `heavy-checks.lock`, holding who has it. It is
 * created by hard-linking a fully written temporary file, which fails when
 * the lock exists: there is no moment when the lock exists without its
 * record, and no read-then-write. Waiters queue as ticket files in
 * `heavy-checks.queue`; only the oldest live ticket tries to take the lock,
 * so a late caller never jumps ahead.
 *
 * A named lane (`--lane render`) is a second gate with its own lock and
 * queue, `heavy-checks.<lane>.lock`. Renders and engine builds queue there,
 * one at a time, without making a test suite wait behind a 40-minute render.
 *
 * A holder is dead when neither its own process nor the command it started
 * is running. A PID alone is not proof: it may have been reused, so the
 * process start time recorded with it must still match. A dead holder's lock
 * is removed under a short `mkdir` mutex, after reading it again, so two
 * waiters cannot both remove it and one of them remove the other's new lock.
 *
 * Plain Node on purpose (no Effect, no workspace imports): tests run it in
 * real child processes.
 *
 * @module heavyCheckLock
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { redactArgv, redactCommandText } from "./redactArgv.ts";

/** Set for the command a gate runs, so a nested `checks run` runs directly. */
export const HEAVY_CHECK_LOCK_ID_ENV = "STUDIO_HEAVY_CHECKS_LOCK_ID";
/** Overrides the folder that holds the lock and the queue. */
export const HEAVY_CHECK_DIR_ENV = "STUDIO_HEAVY_CHECKS_DIR";
/** The thread a provider process works for; see provider/RuntimeInstructions.ts. */
const THREAD_ID_ENV = "SPECWEAVE_STUDIO_THREAD_ID";

/** `--wait-timeout` passed before the lock was free. The command did not run. */
export const HEAVY_CHECK_EXIT_WAIT_TIMEOUT = 75;
/** The command could not be started. */
export const HEAVY_CHECK_EXIT_NOT_STARTED = 127;
/** The checkout did not match the expected commit. The command did not run. */
export const HEAVY_CHECK_EXIT_REF_MISMATCH = 3;

export const HEAVY_CHECK_POLL_MS = 250;
export const HEAVY_CHECK_PROGRESS_MS = 30_000;
/** A takeover mutex older than this was left by a crash and is removed. */
const TAKEOVER_MUTEX_STALE_MS = 10_000;

/** The lane of lint, typecheck and test suites, and of the verification copy. */
export const HEAVY_CHECK_DEFAULT_LANE = "checks";
/** One line per gated run, for measuring waits; see docs/operations/heavy-checks.md. */
export const HEAVY_CHECK_RUN_LOG = "heavy-checks.runs.ndjson";
const RUN_LOG_MAX_BYTES = 5 * 1024 * 1024;
const LANE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export interface HeavyCheckPaths {
  readonly dir: string;
  readonly lane: string;
  readonly lockFile: string;
  readonly queueDir: string;
}

/** A lane name is part of two file names, so it stays lowercase letters, digits and dashes. */
export function isHeavyCheckLane(lane: string): boolean {
  return LANE_PATTERN.test(lane);
}

/**
 * Each lane has its own lock and queue: one command at a time per lane, and a
 * lane never waits for another. The default lane keeps the file names that
 * older builds on the same machine use.
 */
export function heavyCheckPaths(dir: string, lane = HEAVY_CHECK_DEFAULT_LANE): HeavyCheckPaths {
  if (!isHeavyCheckLane(lane)) throw new Error(`not a heavy-check lane name: ${lane}`);
  const stem = lane === HEAVY_CHECK_DEFAULT_LANE ? "heavy-checks" : `heavy-checks.${lane}`;
  return {
    dir,
    lane,
    lockFile: NodePath.join(dir, `${stem}.lock`),
    queueDir: NodePath.join(dir, `${stem}.queue`),
  };
}

/** Lanes with a lock or a queue folder in `dir`, the default lane first. */
export function listHeavyCheckLanes(dir: string): ReadonlyArray<string> {
  let names: Array<string>;
  try {
    names = NodeFS.readdirSync(dir);
  } catch {
    names = [];
  }
  const lanes = new Set<string>();
  for (const name of names) {
    const lane = /^heavy-checks\.([a-z][a-z0-9-]{0,31})\.(?:lock|queue)$/.exec(name)?.[1];
    if (lane !== undefined && lane !== HEAVY_CHECK_DEFAULT_LANE) lanes.add(lane);
  }
  return [HEAVY_CHECK_DEFAULT_LANE, ...[...lanes].sort()];
}

export interface HeavyCheckRecord {
  /** Unique per acquisition; also what a nested call compares. */
  readonly id: string;
  readonly pid: number;
  /** OS process start time, or null where it cannot be read. */
  readonly startedAt: string | null;
  /** The command the holder started, once it runs. */
  readonly childPid?: number;
  readonly childStartedAt?: string | null;
  readonly host: string;
  readonly machineIdentity?: string;
  readonly label: string | null;
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly threadId: string | null;
  /** ISO time the lock was taken. */
  readonly acquiredAt: string;
}

export interface HeavyCheckTicket {
  readonly name: string;
  readonly pid: number;
  readonly startedAt: string | null;
  readonly host: string;
  readonly machineIdentity?: string;
  readonly label: string | null;
  readonly cwd: string;
  readonly threadId: string | null;
  readonly enqueuedAt: string;
}

/** How liveness is read. Tests replace it to stage a reused PID. */
export interface ProcessProbe {
  readonly isRunning: (pid: number) => boolean;
  readonly startTimeOf: (pid: number) => string | null;
  readonly machineIdentity?: () => string | undefined;
}

/** When `pid` started, compared with another observation from the same OS. */
export function processStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    // oxlint-disable-next-line studio/no-global-process-runtime -- plain Node shared with child processes; no Effect runtime.
    if (process.platform === "win32") {
      const ticks = NodeChildProcess.execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ],
        {
          encoding: "utf8",
          timeout: 3_000,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        },
      ).trim();
      return /^\d+$/.test(ticks) ? ticks : null;
    }
    const out = NodeChildProcess.execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
    return out.length === 0 ? null : out.replaceAll(/\s+/g, " ");
  } catch {
    return null;
  }
}

let cachedMachineIdentity: string | null | undefined;

/** A lock records only a hash. Legacy locks still use the hostname. */
function machineIdentity(): string | undefined {
  if (cachedMachineIdentity !== undefined) return cachedMachineIdentity ?? undefined;
  cachedMachineIdentity = null;
  const commandOptions: NodeChildProcess.ExecFileSyncOptionsWithStringEncoding = {
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  };
  let raw: string | undefined;
  try {
    // oxlint-disable-next-line studio/no-global-process-runtime -- plain Node shared with child processes; no Effect runtime.
    switch (process.platform) {
      case "darwin":
        raw = NodeChildProcess.execFileSync(
          "/usr/sbin/ioreg",
          ["-rd1", "-c", "IOPlatformExpertDevice"],
          commandOptions,
        ).match(/"IOPlatformUUID"\s*=\s*"([a-f0-9-]+)"/i)?.[1];
        break;
      case "linux":
        // Container images can share an ID across machines.
        if (!NodeFS.existsSync("/.dockerenv") && !NodeFS.existsSync("/run/.containerenv"))
          raw = NodeFS.readFileSync("/etc/machine-id", "utf8").trim();
        break;
      case "win32":
        raw = NodeChildProcess.execFileSync(
          "reg.exe",
          ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"],
          commandOptions,
        ).match(/MachineGuid\s+REG_SZ\s+([a-f0-9-]+)/i)?.[1];
        break;
    }
  } catch {
    return undefined;
  }
  const normalized = raw?.replaceAll("-", "").toLowerCase();
  if (normalized !== undefined && /^[a-f0-9]{32}$/.test(normalized))
    cachedMachineIdentity = NodeCrypto.createHash("sha256")
      .update(`specwithcode heavy check gate\n${normalized}`)
      .digest("hex");
  return cachedMachineIdentity ?? undefined;
}

function pidRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    // EPERM: it exists and belongs to someone else.
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
}

export const systemProcessProbe: ProcessProbe = {
  isRunning: pidRunning,
  startTimeOf: processStartTime,
  machineIdentity,
};

/** `pid` runs and is still the process that started at `startedAt`. Unknown times count as the same. */
function sameProcessRuns(pid: number, startedAt: string | null, probe: ProcessProbe): boolean {
  if (!probe.isRunning(pid)) return false;
  if (startedAt === null) return true;
  const now = probe.startTimeOf(pid);
  return now === null || now === startedAt;
}

/** Whether the process a record or ticket names, or the command it started, still runs. */
export function holderAlive(
  record: Pick<HeavyCheckRecord, "pid" | "startedAt" | "host"> &
    Partial<Pick<HeavyCheckRecord, "childPid" | "childStartedAt" | "machineIdentity">>,
  probe: ProcessProbe = systemProcessProbe,
): boolean {
  // A foreign lock can live in a shared folder. Only interpret PIDs from this machine.
  const sameMachine =
    record.machineIdentity === undefined
      ? record.host === NodeOS.hostname()
      : record.machineIdentity === (probe.machineIdentity ?? machineIdentity)();
  if (!sameMachine) return true;
  if (sameProcessRuns(record.pid, record.startedAt, probe)) return true;
  return (
    record.childPid !== undefined &&
    sameProcessRuns(record.childPid, record.childStartedAt ?? null, probe)
  );
}

function readText(path: string): string | null {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** A label is free text and may quote a command, so it is redacted like one. */
const redactLabel = (label: string | null | undefined): string | null =>
  label === null || label === undefined ? null : redactCommandText(label);

/** A label from a file, which an older build may have written as typed. */
const readLabel = (label: unknown) => (typeof label === "string" ? redactLabel(label) : null);

/**
 * A record read back, its command and label redacted again: one written before
 * redaction existed (or by an older build) never reaches `checks status`.
 */
function parseRecord(raw: string): HeavyCheckRecord | null {
  try {
    const value = JSON.parse(raw) as Partial<HeavyCheckRecord>;
    if (
      typeof value.id !== "string" ||
      typeof value.pid !== "number" ||
      typeof value.host !== "string"
    )
      return null;
    const command = Array.isArray(value.command)
      ? value.command.filter((arg): arg is string => typeof arg === "string")
      : [];
    return {
      ...(value as HeavyCheckRecord),
      label: readLabel(value.label),
      command: redactArgv(command),
    };
  } catch {
    return null;
  }
}

/** The current holder's record, or null when the lock is free. */
export function readHolder(paths: HeavyCheckPaths): HeavyCheckRecord | null {
  const raw = readText(paths.lockFile);
  return raw === null ? null : parseRecord(raw);
}

/** Live tickets, oldest first. Tickets of processes that are gone are removed. */
export function readQueue(
  paths: HeavyCheckPaths,
  probe: ProcessProbe = systemProcessProbe,
): ReadonlyArray<HeavyCheckTicket> {
  let names: Array<string>;
  try {
    names = NodeFS.readdirSync(paths.queueDir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const tickets: Array<HeavyCheckTicket> = [];
  for (const name of names.sort()) {
    const file = NodePath.join(paths.queueDir, name);
    const raw = readText(file);
    if (raw === null) continue;
    let ticket: HeavyCheckTicket;
    try {
      const value = JSON.parse(raw) as HeavyCheckTicket;
      ticket = { ...value, name, label: readLabel(value.label) };
    } catch {
      continue;
    }
    if (typeof ticket.pid !== "number" || typeof ticket.host !== "string") continue;
    if (holderAlive(ticket, probe)) tickets.push(ticket);
    else NodeFS.rmSync(file, { force: true });
  }
  return tickets;
}

/** Writes `content` to a new file that exists only complete: temporary file, then hard link. */
function createExclusive(target: string, content: string): boolean {
  const temporary = `${target}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  NodeFS.writeFileSync(temporary, content, { flag: "wx" });
  try {
    NodeFS.linkSync(temporary, target);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw cause;
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
}

/**
 * Removes a dead holder's lock. `seen` is the lock's content when it was
 * judged dead; under the mutex it is read again and removed only if unchanged.
 */
function removeDeadLock(paths: HeavyCheckPaths, seen: string): void {
  const mutex = `${paths.lockFile}.takeover`;
  try {
    NodeFS.mkdirSync(mutex);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
    try {
      if (Date.now() - NodeFS.statSync(mutex).mtimeMs > TAKEOVER_MUTEX_STALE_MS)
        NodeFS.rmdirSync(mutex);
    } catch {
      // Gone already, or not ours to remove: the next poll tries again.
    }
    return;
  }
  try {
    if (readText(paths.lockFile) === seen) NodeFS.rmSync(paths.lockFile, { force: true });
  } finally {
    try {
      NodeFS.rmdirSync(mutex);
    } catch {
      // Removed as stale by another waiter.
    }
  }
}

/** Removes the lock when `id` still holds it. Safe from a `process.on("exit")` handler. */
export function releaseHeavyCheckLock(paths: HeavyCheckPaths, id: string): boolean {
  const raw = readText(paths.lockFile);
  if (raw === null || parseRecord(raw)?.id !== id) return false;
  NodeFS.rmSync(paths.lockFile, { force: true });
  return true;
}

/** Replaces the holder's own record, for example once its command has a PID. */
function rewriteRecord(paths: HeavyCheckPaths, record: HeavyCheckRecord): void {
  if (readHolder(paths)?.id !== record.id) return;
  const temporary = `${paths.lockFile}.${process.pid}.update.tmp`;
  NodeFS.writeFileSync(temporary, JSON.stringify(record));
  NodeFS.renameSync(temporary, paths.lockFile);
}

export interface HeavyCheckWaitReport {
  readonly holder: HeavyCheckRecord | null;
  /** 1 is next in line. */
  readonly position: number;
  readonly queued: number;
  readonly waitedMs: number;
  readonly first: boolean;
}

export interface AcquireOptions {
  readonly paths: HeavyCheckPaths;
  readonly label?: string | null;
  readonly command: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Give up after this long; undefined waits forever, 0 never waits. */
  readonly waitTimeoutMs?: number | undefined;
  readonly pollMs?: number;
  readonly progressMs?: number;
  readonly onWait?: (report: HeavyCheckWaitReport) => void;
  readonly probe?: ProcessProbe;
}

export type AcquireResult =
  | { readonly status: "acquired"; readonly record: HeavyCheckRecord; readonly waitedMs: number }
  | {
      readonly status: "timeout";
      readonly holder: HeavyCheckRecord | null;
      readonly waitedMs: number;
    };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Takes the lock, waiting in arrival order behind earlier callers. */
export async function acquireHeavyCheckLock(options: AcquireOptions): Promise<AcquireResult> {
  const { paths } = options;
  const probe = options.probe ?? systemProcessProbe;
  const env = options.env ?? process.env;
  // oxlint-disable-next-line studio/no-global-process-runtime -- plain Node shared with child processes; no Effect runtime.
  const pollMs = options.pollMs ?? (process.platform === "win32" ? 1_000 : HEAVY_CHECK_POLL_MS);
  const progressMs = options.progressMs ?? HEAVY_CHECK_PROGRESS_MS;
  NodeFS.mkdirSync(paths.queueDir, { recursive: true });

  const startedAt = processStartTime(process.pid);
  const cwd = options.cwd ?? process.cwd();
  const label = redactLabel(options.label);
  const threadId = env[THREAD_ID_ENV]?.trim() || null;
  const host = NodeOS.hostname();
  const identity = machineIdentity();
  const began = Date.now();

  // Sorts by arrival time, then PID; the random tail keeps names unique.
  const ticketName = `${String(began).padStart(15, "0")}-${String(process.pid).padStart(10, "0")}-${NodeCrypto.randomBytes(4).toString("hex")}.json`;
  const ticketFile = NodePath.join(paths.queueDir, ticketName);
  NodeFS.writeFileSync(
    ticketFile,
    JSON.stringify({
      pid: process.pid,
      startedAt,
      host,
      machineIdentity: identity,
      label,
      cwd,
      threadId,
      enqueuedAt: new Date(began).toISOString(),
    }),
    { flag: "wx" },
  );
  try {
    let lastReport: number | null = null;
    for (;;) {
      const queue = readQueue(paths, probe);
      const position = Math.max(1, queue.findIndex((ticket) => ticket.name === ticketName) + 1);
      if (position === 1) {
        const record: HeavyCheckRecord = {
          id: NodeCrypto.randomUUID(),
          pid: process.pid,
          startedAt,
          host,
          ...(identity === undefined ? {} : { machineIdentity: identity }),
          label,
          command: redactArgv(options.command),
          cwd,
          threadId,
          acquiredAt: new Date().toISOString(),
        };
        if (createExclusive(paths.lockFile, JSON.stringify(record)))
          return { status: "acquired", record, waitedMs: Date.now() - began };
        const seen = readText(paths.lockFile);
        if (seen !== null) {
          const held = parseRecord(seen);
          // An unreadable record is nobody's: no holder writes one.
          if (held === null || !holderAlive(held, probe)) {
            removeDeadLock(paths, seen);
            continue;
          }
        } else continue;
      }
      const now = Date.now();
      const waitedMs = now - began;
      if (options.waitTimeoutMs !== undefined && waitedMs >= options.waitTimeoutMs)
        return { status: "timeout", holder: readHolder(paths), waitedMs };
      if (lastReport === null || now - lastReport >= progressMs) {
        options.onWait?.({
          holder: readHolder(paths),
          position,
          queued: queue.length,
          waitedMs,
          first: lastReport === null,
        });
        lastReport = now;
      }
      await sleep(
        options.waitTimeoutMs === undefined
          ? pollMs
          : Math.max(1, Math.min(pollMs, options.waitTimeoutMs - waitedMs)),
      );
    }
  } finally {
    NodeFS.rmSync(ticketFile, { force: true });
  }
}

/**
 * Takes the lock only if it is free and nobody waits for it; never waits and
 * never takes over. Null means someone else holds it or is in line.
 * Pass `skipQueuePrune: true` when the caller already checked the queue in a
 * strictly non-mutating way and must never delete unreadable or stale tickets.
 */
export function tryAcquireHeavyCheckLock(
  options: Pick<AcquireOptions, "paths" | "label" | "command" | "cwd" | "env" | "probe"> & {
    readonly skipQueuePrune?: boolean;
  },
): HeavyCheckRecord | null {
  const { paths } = options;
  NodeFS.mkdirSync(paths.queueDir, { recursive: true });
  if (!options.skipQueuePrune && readQueue(paths, options.probe).length > 0) return null;
  const identity = machineIdentity();
  const record: HeavyCheckRecord = {
    id: NodeCrypto.randomUUID(),
    pid: process.pid,
    startedAt: processStartTime(process.pid),
    host: NodeOS.hostname(),
    ...(identity === undefined ? {} : { machineIdentity: identity }),
    label: redactLabel(options.label),
    command: redactArgv(options.command),
    cwd: options.cwd ?? process.cwd(),
    threadId: (options.env ?? process.env)[THREAD_ID_ENV]?.trim() || null,
    acquiredAt: new Date().toISOString(),
  };
  return createExclusive(paths.lockFile, JSON.stringify(record)) ? record : null;
}

/** The caller runs inside the gate's own command, so it may act without taking the lock. */
export function insideHeavyCheckGate(
  paths: HeavyCheckPaths,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const outer = env[HEAVY_CHECK_LOCK_ID_ENV];
  return outer !== undefined && outer.length > 0 && readHolder(paths)?.id === outer;
}

/**
 * The caller runs inside a command that holds some lane. It then runs
 * directly whatever lane it asks for: waiting for a second lane while holding
 * the first is how two callers would block each other for good.
 */
export function insideAnyHeavyCheckLane(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const outer = env[HEAVY_CHECK_LOCK_ID_ENV];
  if (outer === undefined || outer.length === 0) return false;
  return listHeavyCheckLanes(dir).some(
    (lane) => readHolder(heavyCheckPaths(dir, lane))?.id === outer,
  );
}

export interface HeavyCheckRunLine {
  readonly lane: string;
  readonly label: string | null;
  readonly command: string;
  readonly cwd: string;
  readonly threadId: string | null;
  /** ISO time the caller asked for the gate. */
  readonly queuedAt: string;
  readonly waitMs: number;
  /** Null when the command did not run (the wait timed out). */
  readonly runMs: number | null;
  readonly exitCode: number;
  readonly timedOut: boolean;
}

const logSize = (file: string): number => {
  try {
    return NodeFS.statSync(file).size;
  } catch {
    return 0;
  }
};

/**
 * Moves a full log to `.1`. Lanes finish at the same time, so the size is
 * read again under a `mkdir` mutex: a second caller would otherwise move the
 * new one-line log over the history the first just kept.
 */
function rotateRunLog(file: string): void {
  if (logSize(file) <= RUN_LOG_MAX_BYTES) return;
  const mutex = `${file}.rotate`;
  try {
    NodeFS.mkdirSync(mutex);
  } catch {
    try {
      if (Date.now() - NodeFS.statSync(mutex).mtimeMs > TAKEOVER_MUTEX_STALE_MS)
        NodeFS.rmdirSync(mutex);
    } catch {
      // Gone already: the next run rotates.
    }
    return;
  }
  try {
    if (logSize(file) > RUN_LOG_MAX_BYTES) NodeFS.renameSync(file, `${file}.1`);
  } catch {
    // The old log cannot be replaced (held open on Windows): keep appending to this one.
  } finally {
    try {
      NodeFS.rmdirSync(mutex);
    } catch {
      // Removed as stale by another caller.
    }
  }
}

/** Appends one run to the timing log. Never throws: the log must not change a run's outcome. */
export function appendHeavyCheckRunLine(dir: string, line: HeavyCheckRunLine): void {
  try {
    const file = NodePath.join(dir, HEAVY_CHECK_RUN_LOG);
    rotateRunLog(file);
    NodeFS.appendFileSync(file, `${JSON.stringify(line)}\n`);
  } catch {
    // A full disk or a read-only folder: the run itself already finished.
  }
}

const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;

/** `label (command) in cwd, thread X, PID n, since <time>` for one holder. */
export function describeHolder(record: HeavyCheckRecord, now = Date.now()): string {
  // Redacted again: a record written before redaction existed may still hold a secret.
  const command = redactArgv(record.command).join(" ");
  const label = redactLabel(record.label);
  const shown = command.length > 120 ? `${command.slice(0, 117)}...` : command;
  const held = now - Date.parse(record.acquiredAt);
  return [
    label === null ? `"${shown}"` : `${label} ("${shown}")`,
    `in ${record.cwd}`,
    ...(record.threadId === null ? [] : [`thread ${record.threadId}`]),
    `PID ${record.pid}`,
    `since ${record.acquiredAt}${Number.isFinite(held) ? ` (${seconds(held)} ago)` : ""}`,
    ...(record.startedAt === null ? ["process start time unavailable"] : []),
  ].join(", ");
}

/** One stderr line for a waiting caller. */
export function waitLine(report: HeavyCheckWaitReport): string {
  const holder =
    report.holder === null ? "another caller ahead in the queue" : describeHolder(report.holder);
  return report.first
    ? `checks: waiting for the heavy-check gate, held by ${holder}. Position ${report.position} of ${report.queued} waiting.`
    : `checks: still waiting after ${seconds(report.waitedMs)}, position ${report.position} of ${report.queued}; held by ${holder}.`;
}

export interface RunOptions extends Omit<AcquireOptions, "onWait"> {
  /** Where waiting and failure lines go. */
  readonly log?: (line: string) => void;
  readonly stdio?: NodeChildProcess.StdioOptions;
  readonly expectedRef?: string;
  /** Runs right before spawning the command, once the gate is held. */
  readonly beforeSpawn?: () => void;
  /** Runs right after the command exits, while the gate is still held. */
  readonly afterExit?: (result: Pick<RunResult, "exitCode" | "signal">) => void;
}

export interface RunResult {
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  /** Ran directly because the caller was already inside the gate. */
  readonly nested: boolean;
  readonly timedOut: boolean;
  /** Time spent waiting for the lane; 0 for a nested call. */
  readonly waitedMs: number;
}

const FORWARDED_SIGNALS: ReadonlyArray<NodeJS.Signals> = ["SIGINT", "SIGTERM", "SIGHUP"];

async function spawnAndWait(
  options: RunOptions,
  env: NodeJS.ProcessEnv,
  onSpawn: (child: NodeChildProcess.ChildProcess) => void,
): Promise<Pick<RunResult, "exitCode" | "signal">> {
  if (options.expectedRef !== undefined) {
    const head = NodeChildProcess.spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: options.cwd ?? process.cwd(),
      env,
      encoding: "utf8",
      timeout: 5_000,
    });
    const actual = head.status === 0 ? head.stdout.trim() : undefined;
    if (actual !== options.expectedRef) {
      options.log?.(
        `checks: expected commit ${options.expectedRef}, found ${actual ?? "no readable HEAD"}. The command did not run.`,
      );
      return { exitCode: HEAVY_CHECK_EXIT_REF_MISMATCH, signal: null };
    }
  }
  options.beforeSpawn?.();
  const result = await new Promise<Pick<RunResult, "exitCode" | "signal">>((resolve) => {
    const [file, ...args] = options.command;
    const child = NodeChildProcess.spawn(file!, args, {
      cwd: options.cwd ?? process.cwd(),
      env,
      stdio: options.stdio ?? "inherit",
    });
    const forward = (signal: NodeJS.Signals) => {
      child.kill(signal);
    };
    for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
    const done = (result: Pick<RunResult, "exitCode" | "signal">) => {
      for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
      resolve(result);
    };
    child.once("spawn", () => onSpawn(child));
    child.once("error", (cause) => {
      // The program name and Node's message both repeat the raw argv[0].
      const shown = redactArgv([file!])[0]!;
      const message = redactCommandText(cause.message.split(file!).join(shown));
      options.log?.(`checks: cannot start ${shown}: ${message}`);
      done({ exitCode: HEAVY_CHECK_EXIT_NOT_STARTED, signal: null });
    });
    child.once("exit", (code, signal) => {
      done({
        exitCode: code ?? 128 + (signal === null ? 0 : (NodeOS.constants.signals[signal] ?? 0)),
        signal,
      });
    });
  });
  options.afterExit?.(result);
  return result;
}

/**
 * Runs `command` holding the gate and returns its exit code. The lock is
 * released when the command exits, on a forwarded signal included. If this
 * process is killed outright, the lock stays until the command it started is
 * gone too, then the next waiter takes it over.
 */
export async function runUnderHeavyCheckGate(options: RunOptions): Promise<RunResult> {
  const env = options.env ?? process.env;
  const { paths } = options;
  if (options.command.length === 0) throw new Error("checks run needs a command after --");

  if (insideAnyHeavyCheckLane(paths.dir, env)) {
    const result = await spawnAndWait(options, env, () => {});
    return { ...result, nested: true, timedOut: false, waitedMs: 0 };
  }

  const queuedAt = Date.now();
  const logRun = (waitMs: number, runMs: number | null, exitCode: number, timedOut: boolean) => {
    const command = redactArgv(options.command).join(" ");
    appendHeavyCheckRunLine(paths.dir, {
      lane: paths.lane,
      label: redactLabel(options.label),
      command: command.length > 200 ? `${command.slice(0, 197)}...` : command,
      cwd: options.cwd ?? process.cwd(),
      threadId: env[THREAD_ID_ENV]?.trim() || null,
      queuedAt: new Date(queuedAt).toISOString(),
      waitMs,
      runMs,
      exitCode,
      timedOut,
    });
  };
  const acquired = await acquireHeavyCheckLock({
    ...options,
    onWait: (report) => options.log?.(waitLine(report)),
  });
  if (acquired.status === "timeout") {
    options.log?.(
      `checks: gave up after ${seconds(options.waitTimeoutMs ?? 0)}; the gate is held by ${
        acquired.holder === null ? "another caller" : describeHolder(acquired.holder)
      }. The command did not run.`,
    );
    logRun(acquired.waitedMs, null, HEAVY_CHECK_EXIT_WAIT_TIMEOUT, true);
    return {
      exitCode: HEAVY_CHECK_EXIT_WAIT_TIMEOUT,
      signal: null,
      nested: false,
      timedOut: true,
      waitedMs: acquired.waitedMs,
    };
  }

  const { record } = acquired;
  let childRunning = false;
  // If this process exits while its command still runs, the record stays: the command holds the gate.
  const onExit = () => {
    if (!childRunning) releaseHeavyCheckLock(paths, record.id);
  };
  process.on("exit", onExit);
  const ranFrom = Date.now();
  try {
    const result = await spawnAndWait(
      options,
      { ...env, [HEAVY_CHECK_LOCK_ID_ENV]: record.id },
      (child) => {
        if (child.pid === undefined) return;
        childRunning = true;
        child.once("exit", () => {
          childRunning = false;
        });
        rewriteRecord(paths, {
          ...record,
          childPid: child.pid,
          childStartedAt: processStartTime(child.pid),
        });
      },
    );
    logRun(acquired.waitedMs, Date.now() - ranFrom, result.exitCode, false);
    return { ...result, nested: false, timedOut: false, waitedMs: acquired.waitedMs };
  } finally {
    childRunning = false;
    releaseHeavyCheckLock(paths, record.id);
    process.off("exit", onExit);
  }
}

/** `90`, `90s`, `500ms`, `10m` or `2h` in milliseconds; null for anything else. */
export function parseWaitTimeout(text: string): number | null {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text.trim());
  if (match === null) return null;
  const unit =
    match[2] === "ms" ? 1 : match[2] === "m" ? 60_000 : match[2] === "h" ? 3_600_000 : 1000;
  const ms = Math.round(Number(match[1]) * unit);
  return Number.isSafeInteger(ms) ? ms : null;
}
