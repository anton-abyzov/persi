/**
 * Process identity, OS process-table parsing, and safe target matching for
 * `ProviderProcessLedger`.
 *
 * Pure data/matching functions plus `makeDefaultHost` for macOS, Linux, and
 * Windows. Kept separate from the filesystem ledger service so each file stays
 * focused and easy to test across simulated OS tables.
 *
 * @module process/providerProcessIdentity
 */
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ownProcessOwnerId, PROCESS_OWNER_ENV } from "../processOwner.ts";
import {
  POSIX_PROCESS_LIST_ENV,
  parseWindowsProcessList,
  posixStartedEpochMs,
  windowsKillScript,
  type ProcessEntry,
} from "./ownedProcessTree.ts";
import { signalProcessGroup } from "./processGroup.ts";
import { windowsPowerShellPath } from "./windowsSystemTools.ts";

const PROCESS_READ_TIMEOUT = "10 seconds";
const THREAD_ID_ENV = "SPECWEAVE_STUDIO_THREAD_ID";
const KEEP_PROCESS_ENV = "PERSI_KEEP_PROCESS";

export const RecordedProcessSchema = Schema.Struct({
  pid: Schema.Int,
  startTime: Schema.String,
  pgid: Schema.NullOr(Schema.Int),
  command: Schema.String,
  uid: Schema.optional(Schema.Int),
});
export type RecordedProcess = typeof RecordedProcessSchema.Type;

export const OwnerIdentitySchema = Schema.Struct({
  pid: Schema.Int,
  startTime: Schema.String,
});
export type OwnerIdentity = typeof OwnerIdentitySchema.Type;

export const ProviderProcessEntrySchema = Schema.Struct({
  version: Schema.Literal(1),
  id: Schema.String,
  stateDir: Schema.String,
  ownerId: Schema.optional(Schema.String),
  owner: OwnerIdentitySchema,
  root: RecordedProcessSchema,
  /** True only on POSIX when `root.pgid === root.pid` and `root.pgid !== ownerPgid` at spawn. */
  ownsRootGroup: Schema.Boolean,
  groups: Schema.Array(Schema.Int),
  descendants: Schema.Array(RecordedProcessSchema),
  threadId: Schema.optional(Schema.String),
  shared: Schema.Boolean,
  providerInstanceId: Schema.optional(Schema.String),
  recordedAtMs: Schema.Number,
});
export type ProviderProcessEntry = typeof ProviderProcessEntrySchema.Type;

export interface ObservedProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number | null;
  readonly uid: number | null;
  readonly zombie: boolean;
  /**
   * OS process start token:
   * - darwin: `ps -o lstart=` in `LC_ALL=C TZ=UTC`
   * - linux: `/proc/<pid>/stat` field 22 (`starttime` ticks)
   * - win32: `Win32_Process.CreationDate` microsecond FILETIME decimal string
   */
  readonly startTime: string;
  readonly command: string;
}

export interface ProcessEnvTags {
  readonly ownerId?: string;
  readonly threadId?: string;
  readonly keep?: boolean;
}

export type PosixSignalTarget =
  | { readonly kind: "group"; readonly pgid: number }
  | { readonly kind: "process"; readonly pid: number };

export interface ProviderProcessLedgerHost {
  readonly platform: NodeJS.Platform;
  readonly serverPid: number;
  readonly uid: number | null;
  readonly ownerId: string | undefined;
  /** Full OS process table, or undefined when it cannot be read reliably. */
  readonly readProcesses: Effect.Effect<ReadonlyArray<ObservedProcess> | undefined>;
  /** Optional single-pid fast path used during `track` and `updateDescendants`. */
  readonly observePid?: (pid: number) => Effect.Effect<ObservedProcess | undefined>;
  /** Optional POSIX environment reader used as secondary orphan discovery and keep-flag checks. */
  readonly readProcessEnvironment?: (
    processes: ReadonlyArray<ObservedProcess>,
  ) => Effect.Effect<ReadonlyMap<number, ProcessEnvTags> | undefined>;
  readonly signalPosix: (target: PosixSignalTarget, signal: NodeJS.Signals) => void;
  readonly killWindowsVerified: (
    targets: ReadonlyArray<{ readonly pid: number; readonly startTime: string }>,
  ) => Effect.Effect<void>;
  readonly sleep?: (duration: Duration.Input) => Effect.Effect<void>;
  readonly nowMs?: () => number;
}

export interface BlockedProviderProcess {
  readonly entryId: string;
  readonly rootPid: number;
  readonly survivingPids: ReadonlyArray<number>;
  readonly threadId?: string;
  readonly shared: boolean;
  readonly providerInstanceId?: string;
  readonly reason: string;
}

export interface MatchedTargets {
  readonly processes: ReadonlyMap<number, ObservedProcess>;
  readonly eligibleGroups: ReadonlySet<number>;
}

// ---------------------------------------------------------------------------
// OS process table & environment parsers
// ---------------------------------------------------------------------------

const DARWIN_PS_LINE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/u;

export function parseDarwinProcessTable(output: string): ReadonlyArray<ObservedProcess> {
  const rows: Array<ObservedProcess> = [];
  for (const line of output.split("\n")) {
    const match = DARWIN_PS_LINE.exec(line);
    if (match === null) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      uid: Number(match[4]),
      zombie: match[5]!.startsWith("Z"),
      startTime: match[6]!.replace(/\s+/gu, " "),
      command: (match[7] ?? "").trim(),
    });
  }
  return rows;
}

export function parseLinuxProcStat(
  pid: number,
  statContent: string,
  statusContent: string | undefined,
  cmdlineContent: string | undefined,
): ObservedProcess | undefined {
  const openParen = statContent.indexOf("(");
  const closeParen = statContent.lastIndexOf(")");
  if (openParen < 0 || closeParen <= openParen) return undefined;
  const comm = statContent.slice(openParen + 1, closeParen);
  const fields = statContent
    .slice(closeParen + 2)
    .trim()
    .split(/\s+/);
  const state = fields[0];
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const startTime = fields[19];
  if (
    state === undefined ||
    !Number.isSafeInteger(ppid) ||
    !Number.isSafeInteger(pgid) ||
    startTime === undefined ||
    !/^\d+$/u.test(startTime)
  ) {
    return undefined;
  }
  let uid: number | null = null;
  if (statusContent !== undefined) {
    const uidMatch = /^Uid:\s+(\d+)/m.exec(statusContent);
    if (uidMatch !== null) {
      const parsedUid = Number(uidMatch[1]);
      if (Number.isSafeInteger(parsedUid)) uid = parsedUid;
    }
  }
  const cmdline =
    cmdlineContent !== undefined
      ? cmdlineContent.replace(/\0+$/u, "").replaceAll("\0", " ").trim()
      : "";
  return {
    pid,
    ppid,
    pgid,
    uid,
    zombie: state === "Z",
    startTime,
    command: cmdline.length > 0 ? cmdline : comm,
  };
}

export function parseDarwinPsEnvironments(
  stdout: string,
  processes: ReadonlyArray<ObservedProcess>,
): ReadonlyMap<number, ProcessEnvTags> {
  const rowsByPid = new Map<number, string>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match !== null) rowsByPid.set(Number(match[1]), match[2]!.trim());
  }
  const result = new Map<number, ProcessEnvTags>();
  for (const proc of processes) {
    const cmd = proc.command.trim();
    if (!cmd) continue;
    const row = rowsByPid.get(proc.pid);
    if (row === undefined || !row.startsWith(`${cmd} `)) continue;
    const tags = parseEnvTokens(row.slice(cmd.length + 1).split(/\s+/));
    if (tags !== undefined) result.set(proc.pid, tags);
  }
  return result;
}

export function parseProcEnvironString(content: string): ProcessEnvTags | undefined {
  return parseEnvTokens(content.split("\0"));
}

function parseEnvTokens(tokens: ReadonlyArray<string>): ProcessEnvTags | undefined {
  let ownerId: string | undefined;
  let threadId: string | undefined;
  let keep = false;
  for (const token of tokens) {
    const eq = token.indexOf("=");
    if (eq <= 0) continue;
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (key === PROCESS_OWNER_ENV && value.length > 0) ownerId = value;
    else if (key === THREAD_ID_ENV && value.length > 0) threadId = value;
    else if (key === KEEP_PROCESS_ENV && (value === "1" || value.toLowerCase() === "true")) {
      keep = true;
    }
  }
  if (ownerId === undefined && threadId === undefined && !keep) return undefined;
  return {
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(keep ? { keep: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Identity & safety matching
// ---------------------------------------------------------------------------

const GENERIC_INTERPRETERS = new Set([
  "node",
  "node.exe",
  "bun",
  "bun.exe",
  "deno",
  "deno.exe",
  "python",
  "python3",
  "python.exe",
  "sh",
  "bash",
  "zsh",
  "env",
  "ruby",
  "perl",
  "pwsh",
  "pwsh.exe",
  "powershell",
  "powershell.exe",
  "cmd",
  "cmd.exe",
]);

function splitCommandTokens(command: string): ReadonlyArray<string> {
  const tokens: Array<string> = [];
  let index = 0;
  const trimmed = command.trim();
  while (index < trimmed.length && tokens.length < 4) {
    while (index < trimmed.length && /\s/.test(trimmed[index]!)) index += 1;
    if (index >= trimmed.length) break;
    const ch = trimmed[index]!;
    if (ch === '"' || ch === "'") {
      const end = trimmed.indexOf(ch, index + 1);
      if (end > index) {
        tokens.push(trimmed.slice(index + 1, end));
        index = end + 1;
        continue;
      }
    }
    let end = index;
    while (end < trimmed.length && !/\s/.test(trimmed[end]!)) end += 1;
    tokens.push(trimmed.slice(index, end));
    index = end;
  }
  return tokens;
}

function commandBasename(token: string): string {
  const normalized = token.replaceAll("\\", "/").replace(/\/+$/u, "");
  const slash = normalized.lastIndexOf("/");
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  return base.toLowerCase();
}

/**
 * Compares two command strings heuristically. Not used to discard processes in
 * `matchesRecordedProcess`, because script launchers (`env node`, `/bin/sh`)
 * `exec()` in place while keeping the same `(pid, startTime, uid)`.
 */
export function commandsCompatible(recordedCommand: string, liveCommand: string): boolean {
  const recorded = recordedCommand.trim();
  const live = liveCommand.trim();
  if (recorded.length === 0 || live.length === 0) return true;
  if (recorded === live) return true;

  const recordedTokens = splitCommandTokens(recorded);
  const liveTokens = splitCommandTokens(live);
  const recordedBase = commandBasename(recordedTokens[0] ?? "");
  const liveBase = commandBasename(liveTokens[0] ?? "");

  if (recordedBase.length > 0 && recordedBase === liveBase) {
    if (!GENERIC_INTERPRETERS.has(recordedBase)) return true;
    const recordedArg = recordedTokens[1]?.toLowerCase() ?? "";
    const liveArg = liveTokens[1]?.toLowerCase() ?? "";
    if (recordedArg.length === 0 || liveArg.length === 0) return true;
    return recordedArg === liveArg || commandBasename(recordedArg) === commandBasename(liveArg);
  }

  if (
    liveTokens.length === 1 &&
    liveBase.length >= 3 &&
    recorded.toLowerCase().includes(liveBase)
  ) {
    return true;
  }
  return false;
}

/**
 * Excludes OS system daemons and installed GUI apps (e.g. Chrome, another
 * Persi.app instance) matching `resourceTelemetry/LeftoverProcesses.ts`.
 */
export function isSystemProtectedCommand(command: string, platform: NodeJS.Platform): boolean {
  const trimmed = command.trim();
  if (platform !== "darwin") return false;
  return (
    trimmed.startsWith("/System/") ||
    trimmed.startsWith("/Applications/") ||
    /^\/Users\/[^/]+\/Applications\//u.test(trimmed)
  );
}

/**
 * Matches a live OS process against a recorded identity by `(pid, startTime, uid)`.
 * Like `ownedProcessTree.ts`, a process that `exec()`s in place (e.g. `/usr/bin/env node`
 * -> `node`, `/bin/sh` -> `node`, or `process.title = "pi"`) keeps the same pid, start
 * time, and uid and is still the same process.
 */
export function matchesRecordedProcess(
  recorded: RecordedProcess,
  live: ObservedProcess | undefined,
  platform: NodeJS.Platform,
  myUid: number | null,
): boolean {
  if (live === undefined || live.zombie) return false;
  if (live.pid !== recorded.pid || live.pid <= 1) return false;
  if (recorded.startTime.length === 0 || live.startTime !== recorded.startTime) return false;
  if (platform !== "win32") {
    if (recorded.uid !== undefined && live.uid !== null && live.uid !== recorded.uid) return false;
    if (myUid !== null && live.uid !== null && live.uid !== myUid) return false;
  }
  return !isSystemProtectedCommand(live.command, platform);
}

export function computeProtectedPids(
  table: ReadonlyArray<ObservedProcess>,
  serverPid: number,
): ReadonlySet<number> {
  const byPid = new Map(table.map((row) => [row.pid, row]));
  const protectedPids = new Set<number>([0, 1, serverPid]);
  let cursor = byPid.get(serverPid);
  let hops = 0;
  while (cursor !== undefined && cursor.ppid > 1 && hops < 256) {
    if (protectedPids.has(cursor.ppid)) break;
    protectedPids.add(cursor.ppid);
    cursor = byPid.get(cursor.ppid);
    hops += 1;
  }
  return protectedPids;
}

export function computeServerDescendants(
  table: ReadonlyArray<ObservedProcess>,
  serverPid: number,
): ReadonlySet<number> {
  const children = new Map<number, Array<ObservedProcess>>();
  for (const row of table) {
    if (row.pid === row.ppid) continue;
    const list = children.get(row.ppid);
    if (list === undefined) children.set(row.ppid, [row]);
    else list.push(row);
  }
  const descendants = new Set<number>();
  const queue: Array<number> = [serverPid];
  while (queue.length > 0) {
    const parent = queue.pop()!;
    for (const child of children.get(parent) ?? []) {
      if (descendants.has(child.pid)) continue;
      descendants.add(child.pid);
      queue.push(child.pid);
    }
  }
  return descendants;
}

export function childStartedAfterParent(
  parent: ObservedProcess,
  child: ObservedProcess,
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") {
    if (!/^\d+$/u.test(parent.startTime) || !/^\d+$/u.test(child.startTime)) return false;
    return BigInt(child.startTime) >= BigInt(parent.startTime);
  }
  if (platform === "linux") {
    if (/^\d+$/u.test(parent.startTime) && /^\d+$/u.test(child.startTime)) {
      return BigInt(child.startTime) >= BigInt(parent.startTime);
    }
    return true;
  }
  const parentMs = posixStartedEpochMs(parent.startTime);
  const childMs = posixStartedEpochMs(child.startTime);
  if (Number.isFinite(parentMs) && Number.isFinite(childMs)) {
    return childMs >= parentMs - 2_000;
  }
  return true;
}

export function toRecordedProcess(row: ObservedProcess): RecordedProcess {
  return {
    pid: row.pid,
    startTime: row.startTime,
    pgid: row.pgid,
    command: row.command,
    ...(row.uid !== null ? { uid: row.uid } : {}),
  };
}

/**
 * Resolves all currently live processes and eligible POSIX process groups
 * belonging to a dead-owner ledger entry.
 */
export function resolveLiveTargetsForEntry(input: {
  readonly entry: ProviderProcessEntry;
  readonly table: ReadonlyArray<ObservedProcess>;
  readonly platform: NodeJS.Platform;
  readonly serverPid: number;
  readonly serverPgid: number | null;
  readonly myUid: number | null;
  readonly protectedPids: ReadonlySet<number>;
  readonly extraMatched?: ReadonlyMap<number, RecordedProcess>;
  readonly envMap?: ReadonlyMap<number, ProcessEnvTags>;
}): MatchedTargets {
  const { entry, table, platform, serverPid, serverPgid, myUid, protectedPids, envMap } = input;
  const byPid = new Map<number, ObservedProcess>();
  const childrenByPpid = new Map<number, Array<ObservedProcess>>();
  const membersByPgid = new Map<number, Array<ObservedProcess>>();

  for (const row of table) {
    byPid.set(row.pid, row);
    if (row.pid !== row.ppid) {
      const list = childrenByPpid.get(row.ppid);
      if (list === undefined) childrenByPpid.set(row.ppid, [row]);
      else list.push(row);
    }
    if (row.pgid !== null && row.pgid > 1) {
      const list = membersByPgid.get(row.pgid);
      if (list === undefined) membersByPgid.set(row.pgid, [row]);
      else list.push(row);
    }
  }

  // Any process marked PERSI_KEEP_PROCESS=1 and its entire live subtree are excluded.
  const keptPids = new Set<number>();
  if (envMap !== undefined) {
    const keptQueue: Array<number> = [];
    for (const [pid, tags] of envMap) {
      if (tags.keep === true && !keptPids.has(pid)) {
        keptPids.add(pid);
        keptQueue.push(pid);
      }
    }
    while (keptQueue.length > 0) {
      const parentPid = keptQueue.pop()!;
      for (const child of childrenByPpid.get(parentPid) ?? []) {
        if (!keptPids.has(child.pid)) {
          keptPids.add(child.pid);
          keptQueue.push(child.pid);
        }
      }
    }
  }

  const matched = new Map<number, ObservedProcess>();
  const queue: Array<ObservedProcess> = [];
  const admit = (row: ObservedProcess) => {
    if (row.zombie || row.pid <= 1 || protectedPids.has(row.pid) || keptPids.has(row.pid)) return;
    if (platform !== "win32" && myUid !== null && row.uid !== null && row.uid !== myUid) return;
    if (isSystemProtectedCommand(row.command, platform)) return;
    if (matched.has(row.pid)) return;
    matched.set(row.pid, row);
    queue.push(row);
  };

  const recordedCandidates: Array<RecordedProcess> = [
    entry.root,
    ...entry.descendants,
    ...(input.extraMatched ? input.extraMatched.values() : []),
  ];
  for (const recorded of recordedCandidates) {
    const live = byPid.get(recorded.pid);
    if (matchesRecordedProcess(recorded, live, platform, myUid)) {
      admit(live!);
    }
  }

  const walkChildren = () => {
    while (queue.length > 0) {
      const parent = queue.shift()!;
      for (const child of childrenByPpid.get(parent.pid) ?? []) {
        if (child.zombie || matched.has(child.pid) || keptPids.has(child.pid)) continue;
        if (!childStartedAfterParent(parent, child, platform)) continue;
        admit(child);
      }
    }
  };
  walkChildren();

  const eligibleGroups = new Set<number>();
  if (platform !== "win32") {
    const candidateGroups = new Set<number>(entry.groups);
    if (entry.ownsRootGroup && entry.root.pgid !== null && entry.root.pgid > 1) {
      candidateGroups.add(entry.root.pgid);
    }
    for (const pgid of candidateGroups) {
      if (pgid <= 1 || pgid === serverPid || (serverPgid !== null && pgid === serverPgid)) continue;
      const members = membersByPgid.get(pgid) ?? [];
      if (members.length === 0) continue;
      if (members.some((member) => protectedPids.has(member.pid))) continue;
      if (myUid !== null && members.some((member) => member.uid !== null && member.uid !== myUid)) {
        continue;
      }
      if (!members.some((member) => matched.has(member.pid))) continue;
      const hasKeptOrProtectedMember = members.some(
        (member) => keptPids.has(member.pid) || isSystemProtectedCommand(member.command, platform),
      );
      if (!hasKeptOrProtectedMember) {
        eligibleGroups.add(pgid);
      }
      for (const member of members) admit(member);
    }
    walkChildren();
  }

  return { processes: matched, eligibleGroups };
}

export function blockedMatchesThread(
  blocked: BlockedProviderProcess,
  threadId: string,
  providerInstanceId?: string,
): boolean {
  if (!blocked.shared) {
    if (blocked.threadId !== undefined) return blocked.threadId === threadId;
    if (blocked.providerInstanceId !== undefined) {
      return providerInstanceId === undefined || blocked.providerInstanceId === providerInstanceId;
    }
    return true;
  }
  if (blocked.providerInstanceId !== undefined) {
    if (providerInstanceId !== undefined && blocked.providerInstanceId === providerInstanceId) {
      return true;
    }
    if (blocked.threadId !== undefined && blocked.threadId === threadId) {
      return true;
    }
    return providerInstanceId === undefined;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Default OS host (macOS / Linux / Windows)
// ---------------------------------------------------------------------------

const WINDOWS_PROCESS_LIST_SCRIPT =
  "$ErrorActionPreference='Stop';" +
  "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId," +
  "@{n='Start';e={if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc().ToString() } else { $null }}}," +
  "CommandLine | ConvertTo-Json -Compress";

const windowsSingleProcessScript = (pid: number): string =>
  "$ErrorActionPreference='Stop';" +
  `Get-CimInstance Win32_Process -Filter "ProcessId=${Math.trunc(pid)}" | ` +
  "Select-Object ProcessId,ParentProcessId," +
  "@{n='Start';e={if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc().ToString() } else { $null }}}," +
  "CommandLine | ConvertTo-Json -Compress";

const processEntryToObserved = (entry: ProcessEntry): ObservedProcess => ({
  pid: entry.pid,
  ppid: entry.ppid,
  pgid: entry.pgid,
  uid: null,
  zombie: false,
  startTime: entry.started,
  command: entry.command,
});

export const makeDefaultHost = Effect.gen(function* () {
  const platform = yield* HostProcessPlatform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const serverPid = process.pid;
  const uid =
    platform !== "win32" && typeof process.getuid === "function" ? process.getuid() : null;

  const observeLinuxPid = (pid: number): Effect.Effect<ObservedProcess | undefined> =>
    Effect.gen(function* () {
      const stat = yield* fs.readFileString(`/proc/${pid}/stat`);
      const status = yield* fs
        .readFileString(`/proc/${pid}/status`)
        .pipe(Effect.orElseSucceed(() => undefined));
      const cmdline = yield* fs
        .readFileString(`/proc/${pid}/cmdline`)
        .pipe(Effect.orElseSucceed(() => undefined));
      return parseLinuxProcStat(pid, stat, status, cmdline);
    }).pipe(Effect.orElseSucceed(() => undefined));

  const readDarwinPs = (
    selection: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlyArray<ObservedProcess> | undefined> =>
    spawner
      .string(
        ChildProcess.make(
          "/bin/ps",
          ["-ww", "-o", "pid=,ppid=,pgid=,uid=,stat=,lstart=,args=", ...selection],
          {
            env: { ...POSIX_PROCESS_LIST_ENV },
            extendEnv: true,
            stdin: "ignore",
            stderr: "ignore",
          },
        ),
      )
      .pipe(
        Effect.timeout(PROCESS_READ_TIMEOUT),
        Effect.map(parseDarwinProcessTable),
        Effect.orElseSucceed(() => undefined),
      );

  const readWindowsScript = (
    script: string,
  ): Effect.Effect<ReadonlyArray<ObservedProcess> | undefined> =>
    spawner
      .string(
        ChildProcess.make(
          windowsPowerShellPath(),
          ["-NoProfile", "-NonInteractive", "-Command", script],
          {
            stdin: "ignore",
            stderr: "ignore",
          },
        ),
      )
      .pipe(
        Effect.timeout(PROCESS_READ_TIMEOUT),
        Effect.map((text) => {
          const trimmed = text.trim();
          if (trimmed.length === 0) return [];
          const parsed = parseWindowsProcessList(trimmed);
          return parsed?.map(processEntryToObserved);
        }),
        Effect.orElseSucceed(() => undefined),
      );

  const readProcesses: Effect.Effect<ReadonlyArray<ObservedProcess> | undefined> = Effect.suspend(
    () => {
      if (platform === "darwin") {
        return readDarwinPs(["-A"]).pipe(
          Effect.map((rows) =>
            rows !== undefined && rows.some((row) => row.pid === serverPid) ? rows : undefined,
          ),
        );
      }
      if (platform === "linux") {
        return fs.readDirectory("/proc").pipe(
          Effect.flatMap((names) =>
            Effect.forEach(
              names.filter((name) => /^\d+$/.test(name)),
              (name) => observeLinuxPid(Number(name)),
              { concurrency: 16 },
            ),
          ),
          Effect.map((rows) => {
            const valid = rows.filter((row): row is ObservedProcess => row !== undefined);
            return valid.some((row) => row.pid === serverPid) ? valid : undefined;
          }),
          Effect.orElseSucceed(() => undefined),
        );
      }
      if (platform === "win32") {
        return readWindowsScript(WINDOWS_PROCESS_LIST_SCRIPT).pipe(
          Effect.map((rows) =>
            rows !== undefined && rows.some((row) => row.pid === serverPid) ? rows : undefined,
          ),
        );
      }
      return Effect.succeed(undefined);
    },
  );

  const observePid = (pid: number): Effect.Effect<ObservedProcess | undefined> => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return Effect.succeed(undefined);
    if (platform === "darwin") {
      return readDarwinPs(["-p", String(pid)]).pipe(
        Effect.map((rows) => rows?.find((row) => row.pid === pid)),
      );
    }
    if (platform === "linux") return observeLinuxPid(pid);
    if (platform === "win32") {
      return readWindowsScript(windowsSingleProcessScript(pid)).pipe(
        Effect.map((rows) => rows?.find((row) => row.pid === pid)),
      );
    }
    return Effect.succeed(undefined);
  };

  const readProcessEnvironment = (
    processes: ReadonlyArray<ObservedProcess>,
  ): Effect.Effect<ReadonlyMap<number, ProcessEnvTags> | undefined> => {
    if (platform === "darwin") {
      return spawner
        .string(
          ChildProcess.make("/bin/ps", ["-axww", "-E", "-o", "pid=,command="], {
            env: { ...POSIX_PROCESS_LIST_ENV },
            extendEnv: true,
            stdin: "ignore",
            stderr: "ignore",
          }),
        )
        .pipe(
          Effect.timeout(PROCESS_READ_TIMEOUT),
          Effect.map((stdout) => parseDarwinPsEnvironments(stdout, processes)),
          Effect.orElseSucceed(() => undefined),
        );
    }
    if (platform === "linux") {
      const protectedPids = computeProtectedPids(processes, serverPid);
      const candidates = processes.filter(
        (proc) =>
          !proc.zombie &&
          !protectedPids.has(proc.pid) &&
          (uid === null || proc.uid === null || proc.uid === uid),
      );
      return Effect.forEach(
        candidates,
        (proc) =>
          fs.readFileString(`/proc/${proc.pid}/environ`).pipe(
            Effect.map((content) => [proc.pid, parseProcEnvironString(content)] as const),
            Effect.orElseSucceed(() => [proc.pid, undefined] as const),
          ),
        { concurrency: 16 },
      ).pipe(
        Effect.map((pairs) => {
          const map = new Map<number, ProcessEnvTags>();
          for (const [pid, tags] of pairs) {
            if (tags !== undefined) map.set(pid, tags);
          }
          return map as ReadonlyMap<number, ProcessEnvTags>;
        }),
      );
    }
    return Effect.succeed(undefined);
  };

  const killWindowsVerified = (
    targets: ReadonlyArray<{ readonly pid: number; readonly startTime: string }>,
  ): Effect.Effect<void> => {
    const entries: Array<ProcessEntry> = targets
      .filter((target) => /^\d+$/u.test(target.startTime))
      .map((target) => ({
        pid: target.pid,
        ppid: 0,
        pgid: null,
        started: target.startTime,
        command: "",
      }));
    if (entries.length === 0) return Effect.void;
    return spawner
      .string(
        ChildProcess.make(
          windowsPowerShellPath(),
          ["-NoProfile", "-NonInteractive", "-Command", windowsKillScript(entries)],
          {
            stdin: "ignore",
            stderr: "ignore",
          },
        ),
      )
      .pipe(Effect.timeout(PROCESS_READ_TIMEOUT), Effect.asVoid, Effect.ignore);
  };

  const host: ProviderProcessLedgerHost = {
    platform,
    serverPid,
    uid,
    ownerId: ownProcessOwnerId(),
    readProcesses,
    observePid,
    readProcessEnvironment,
    signalPosix: (target, signal) => {
      if (target.kind === "group") signalProcessGroup(target.pgid, signal);
      else process.kill(target.pid, signal);
    },
    killWindowsVerified,
  };
  return host;
});
