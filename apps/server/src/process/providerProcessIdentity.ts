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

const WINDOWS_GUI_LAUNCHER_BASENAMES = new Set(
  "javaw.exe pythonw.exe pyw.exe git-gui.exe git-bash.exe gitk.exe mintty.exe wish.exe jconsole.exe javaws.exe policytool.exe".split(
    " ",
  ),
);

const WINDOWS_CLI_RUNTIME_BASENAMES = new Set(
  "node.exe bun.exe deno.exe python.exe python3.exe py.exe pytest.exe pip.exe pip3.exe uv.exe git.exe bash.exe sh.exe ssh.exe pwsh.exe powershell.exe cmd.exe dotnet.exe java.exe javac.exe jar.exe jshell.exe javadoc.exe jstack.exe jmap.exe jcmd.exe jps.exe keytool.exe go.exe ruby.exe perl.exe php.exe cmake.exe ctest.exe ninja.exe msbuild.exe clang.exe clang++.exe gcc.exe g++.exe rustc.exe cargo.exe gh.exe docker.exe mvn.exe gradle.exe codex.exe claude.exe opencode.exe pi.exe".split(
    " ",
  ),
);

const WINDOWS_CLI_TOOLCHAIN_DIR_PATTERNS: ReadonlyArray<RegExp> = [
  /^[a-z]:\/program files(?: \(x86\))?\/(?:dotnet|go\/bin|nodejs|powershell)\//u,
  /^[a-z]:\/program files(?: \(x86\))?\/python[^/]*\/scripts\//u,
  /^[a-z]:\/users\/[^/]+\/appdata\/local\/programs\/(?:nodejs\/|python\/python[^/]*\/scripts\/)/u,
];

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

/** Core OS daemons that must never be signalled even if somehow recorded. */
export function isOsCoreSystemCommand(command: string, platform: NodeJS.Platform): boolean {
  if (platform !== "darwin") return false;
  const executable = splitCommandTokens(command)[0] ?? command.trim();
  return executable.startsWith("/System/");
}

/**
 * Installed GUI applications (e.g. Chrome, another Persi.app instance) that unrecorded
 * descendant walks and environment scans must not signal. Toolchains inside
 * `Xcode.app/Contents/Developer/` and CLI runtimes under Windows `Program Files`
 * (such as `node.exe`, `python.exe`, `git.exe`) are intentionally NOT excluded.
 */
export function isInstalledAppCommand(command: string, platform: NodeJS.Platform): boolean {
  const executable = splitCommandTokens(command)[0] ?? command.trim();
  if (executable.length === 0) return false;
  if (platform === "darwin") {
    const inApps =
      executable.startsWith("/Applications/") ||
      /^\/Users\/[^/]+\/Applications\//u.test(executable);
    if (!inApps) return false;
    return !executable.includes("/Contents/Developer/");
  }
  if (platform === "win32") {
    const rawBasename = commandBasename(executable);
    const basename = rawBasename.includes(".") ? rawBasename : `${rawBasename}.exe`;
    const normalized = executable.replaceAll("\\", "/").toLowerCase();
    const inInstalledAppDir =
      /^[a-z]:\/program files(?: \(x86\))?\//u.test(normalized) ||
      /^[a-z]:\/users\/[^/]+\/appdata\/local\/(?:programs|google|microsoft\/edge|discord|slack|spotify|brave-browser|vivaldi)\//u.test(
        normalized,
      ) ||
      /^[a-z]:\/users\/[^/]+\/appdata\/local\/[^/]+\/app-[^/]+\//u.test(normalized);
    if (!inInstalledAppDir) return false;
    if (WINDOWS_GUI_LAUNCHER_BASENAMES.has(basename)) return true;
    if (WINDOWS_CLI_RUNTIME_BASENAMES.has(basename)) return false;
    if (WINDOWS_CLI_TOOLCHAIN_DIR_PATTERNS.some((pattern) => pattern.test(normalized))) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Excludes OS system daemons and installed GUI apps for unrecorded descendant discovery
 * and environment scans. Recorded identity matches use `isOsCoreSystemCommand` only so
 * tracked binaries under `/Applications/` or `Program Files` are never judged gone.
 */
export function isSystemProtectedCommand(command: string, platform: NodeJS.Platform): boolean {
  return isOsCoreSystemCommand(command, platform) || isInstalledAppCommand(command, platform);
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
  return !isOsCoreSystemCommand(live.command, platform);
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

/**
 * Computes PIDs whose entire live subtrees must be excluded from recovery:
 * 1. Processes carrying `PERSI_KEEP_PROCESS=1` (never applied to `neverExcludePid`,
 *    so a keep flag on a recorded provider root cannot trick recovery into treating
 *    the live provider as exited).
 * 2. Processes carrying a different `SPECWEAVE_STUDIO_PROCESS_OWNER` than
 *    `expectedOwnerId` (plus their direct parent when it is not `neverExcludePid`
 *    or PID 1, protecting a second Persi server started from an agent's shell).
 */
export function computeExcludedSubtreePids(input: {
  readonly table: ReadonlyArray<ObservedProcess>;
  readonly envMap: ReadonlyMap<number, ProcessEnvTags> | undefined;
  readonly expectedOwnerId?: string;
  readonly protectedPids: ReadonlySet<number>;
  readonly neverExcludePid?: number;
  readonly byPid?: ReadonlyMap<number, ObservedProcess>;
  readonly childrenByPpid?: ReadonlyMap<number, ReadonlyArray<ObservedProcess>>;
}): ReadonlySet<number> {
  const excluded = new Set<number>();
  const { envMap, expectedOwnerId, protectedPids, neverExcludePid } = input;
  if (envMap === undefined) return excluded;

  const byPid = input.byPid ?? new Map(input.table.map((row) => [row.pid, row]));
  let childrenByPpid = input.childrenByPpid;
  if (childrenByPpid === undefined) {
    const built = new Map<number, Array<ObservedProcess>>();
    for (const row of input.table) {
      if (row.pid === row.ppid) continue;
      const list = built.get(row.ppid);
      if (list === undefined) built.set(row.ppid, [row]);
      else list.push(row);
    }
    childrenByPpid = built;
  }

  const queue: Array<number> = [];
  const mark = (pid: number) => {
    if (pid <= 1 || pid === neverExcludePid || excluded.has(pid)) return;
    excluded.add(pid);
    queue.push(pid);
  };

  for (const [pid, tags] of envMap) {
    if (tags.keep === true && pid !== neverExcludePid) {
      mark(pid);
    }
    if (
      expectedOwnerId !== undefined &&
      tags.ownerId !== undefined &&
      tags.ownerId !== expectedOwnerId
    ) {
      mark(pid);
      const row = byPid.get(pid);
      if (
        row !== undefined &&
        row.ppid > 1 &&
        row.ppid !== neverExcludePid &&
        !protectedPids.has(row.ppid)
      ) {
        mark(row.ppid);
      }
    }
  }

  while (queue.length > 0) {
    const parentPid = queue.pop()!;
    for (const child of childrenByPpid.get(parentPid) ?? []) {
      mark(child.pid);
    }
  }
  return excluded;
}

export function mergeEntryDescendants(
  entry: ProviderProcessEntry,
  remembered: ReadonlyMap<number, RecordedProcess> | undefined,
  maxDescendants: number,
): ProviderProcessEntry {
  if (remembered === undefined || remembered.size === 0) return entry;
  const byPid = new Map<number, RecordedProcess>();
  for (const desc of entry.descendants) {
    if (desc.pid !== entry.root.pid) byPid.set(desc.pid, desc);
  }
  let changed = false;
  for (const [pid, rec] of remembered) {
    if (pid === entry.root.pid) continue;
    const prev = byPid.get(pid);
    if (prev === undefined && byPid.size >= maxDescendants) continue;
    if (prev === undefined || prev.startTime !== rec.startTime || prev.command !== rec.command) {
      byPid.set(pid, rec);
      changed = true;
    }
  }
  if (!changed) return entry;
  return {
    ...entry,
    descendants: [...byPid.values()],
  };
}

/**
 * Returns true only when `raw` parses as a JSON object with an integer `version > 1`.
 * Used to distinguish corrupt ledger files from files written by a newer Persi version.
 */
export function isNewerSchemaVersionJson(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    const version = (parsed as { version?: unknown }).version;
    return typeof version === "number" && Number.isInteger(version) && version > 1;
  } catch {
    return false;
  }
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
  readonly expectedOwnerId?: string;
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

  const expectedOwnerId = input.expectedOwnerId ?? entry.ownerId;
  const excludedPids = computeExcludedSubtreePids({
    table,
    envMap,
    ...(expectedOwnerId !== undefined ? { expectedOwnerId } : {}),
    protectedPids,
    neverExcludePid: entry.root.pid,
    byPid,
    childrenByPpid,
  });

  const matched = new Map<number, ObservedProcess>();
  const recordedPids = new Set<number>();
  const queue: Array<ObservedProcess> = [];
  const admit = (row: ObservedProcess, isRecorded: boolean) => {
    if (row.zombie || row.pid <= 1 || protectedPids.has(row.pid) || excludedPids.has(row.pid)) {
      return;
    }
    if (platform !== "win32" && myUid !== null && row.uid !== null && row.uid !== myUid) return;
    if (
      isRecorded
        ? isOsCoreSystemCommand(row.command, platform)
        : isSystemProtectedCommand(row.command, platform)
    ) {
      return;
    }
    if (isRecorded) recordedPids.add(row.pid);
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
      admit(live!, true);
    }
  }

  const walkChildren = () => {
    while (queue.length > 0) {
      const parent = queue.shift()!;
      for (const child of childrenByPpid.get(parent.pid) ?? []) {
        if (child.zombie || matched.has(child.pid) || excludedPids.has(child.pid)) continue;
        if (!childStartedAfterParent(parent, child, platform)) continue;
        admit(child, false);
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
      const hasExcludedOrProtectedMember = members.some(
        (member) =>
          excludedPids.has(member.pid) ||
          isOsCoreSystemCommand(member.command, platform) ||
          (!recordedPids.has(member.pid) && isSystemProtectedCommand(member.command, platform)),
      );
      if (!hasExcludedOrProtectedMember) {
        eligibleGroups.add(pgid);
      }
      for (const member of members) admit(member, recordedPids.has(member.pid));
    }
    walkChildren();
  }

  return { processes: matched, eligibleGroups };
}

export function isOwnerlessNonShared(blocked: BlockedProviderProcess): boolean {
  return (
    !blocked.shared && blocked.threadId === undefined && blocked.providerInstanceId === undefined
  );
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
    return false;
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

export function makeEntryBlockedRecord(
  entry: ProviderProcessEntry,
  survivingPids: ReadonlyArray<number>,
  reason: string,
): BlockedProviderProcess {
  return {
    entryId: entry.id,
    rootPid: entry.root.pid,
    survivingPids,
    ...(entry.threadId !== undefined ? { threadId: entry.threadId } : {}),
    shared: entry.shared,
    ...(entry.providerInstanceId !== undefined
      ? { providerInstanceId: entry.providerInstanceId }
      : {}),
    reason,
  };
}

export function discoverLiveDescendants(input: {
  readonly entry: ProviderProcessEntry;
  readonly recordedDescendants: ReadonlyMap<number, RecordedProcess>;
  readonly table: ReadonlyArray<ObservedProcess>;
  readonly byPid: ReadonlyMap<number, ObservedProcess>;
  readonly platform: NodeJS.Platform;
  readonly serverPid: number;
  readonly uid: number | null;
  readonly maxDescendants: number;
}): {
  readonly nextRoot: RecordedProcess;
  readonly descendants: Map<number, RecordedProcess>;
  readonly changed: boolean;
} {
  const { entry, recordedDescendants, table, byPid, platform, serverPid, uid, maxDescendants } =
    input;
  const protectedPids = computeProtectedPids(table, serverPid);
  const childrenByPpid = new Map<number, Array<ObservedProcess>>();
  for (const row of table) {
    if (row.pid === row.ppid) continue;
    const list = childrenByPpid.get(row.ppid);
    if (list === undefined) childrenByPpid.set(row.ppid, [row]);
    else list.push(row);
  }

  let nextRoot = entry.root;
  let changed = false;
  const queue: Array<ObservedProcess> = [];
  const liveDescendantMap = new Map<number, RecordedProcess>();

  const liveRoot = byPid.get(entry.root.pid);
  if (matchesRecordedProcess(entry.root, liveRoot, platform, uid)) {
    if (liveRoot!.command !== entry.root.command) {
      nextRoot = toRecordedProcess(liveRoot!);
      changed = true;
    }
    queue.push(liveRoot!);
  }

  for (const rec of recordedDescendants.values()) {
    const live = byPid.get(rec.pid);
    if (matchesRecordedProcess(rec, live, platform, uid)) {
      liveDescendantMap.set(live!.pid, toRecordedProcess(live!));
      queue.push(live!);
    }
  }

  while (queue.length > 0 && liveDescendantMap.size < maxDescendants) {
    const parent = queue.shift()!;
    for (const child of childrenByPpid.get(parent.pid) ?? []) {
      if (
        child.zombie ||
        child.pid <= 1 ||
        child.pid === entry.root.pid ||
        protectedPids.has(child.pid) ||
        liveDescendantMap.has(child.pid)
      ) {
        continue;
      }
      if (platform !== "win32" && uid !== null && child.uid !== null && child.uid !== uid) {
        continue;
      }
      if (isSystemProtectedCommand(child.command, platform)) continue;
      if (!childStartedAfterParent(parent, child, platform)) continue;
      liveDescendantMap.set(child.pid, toRecordedProcess(child));
      queue.push(child);
      if (liveDescendantMap.size >= maxDescendants) break;
    }
  }

  if (liveDescendantMap.size !== recordedDescendants.size) {
    changed = true;
  } else {
    for (const [pid, nextRec] of liveDescendantMap) {
      const prev = recordedDescendants.get(pid);
      if (
        prev === undefined ||
        prev.startTime !== nextRec.startTime ||
        prev.command !== nextRec.command
      ) {
        changed = true;
        break;
      }
    }
  }

  return { nextRoot, descendants: liveDescendantMap, changed };
}

export function hasLiveOwnOwnerProcess(input: {
  readonly table: ReadonlyArray<ObservedProcess>;
  readonly envMap: ReadonlyMap<number, ProcessEnvTags>;
  readonly ownerId: string | undefined;
  readonly serverPid: number;
  readonly uid: number | null;
}): boolean {
  const { table, envMap, ownerId, serverPid, uid } = input;
  if (ownerId === undefined) return true;
  const protectedPids = computeProtectedPids(table, serverPid);
  const serverDescendants = computeServerDescendants(table, serverPid);
  for (const proc of table) {
    if (
      proc.zombie ||
      proc.pid <= 1 ||
      protectedPids.has(proc.pid) ||
      serverDescendants.has(proc.pid)
    ) {
      continue;
    }
    if (uid !== null && proc.uid !== null && proc.uid !== uid) continue;
    const tags = envMap.get(proc.pid);
    if (tags !== undefined && tags.ownerId === ownerId && tags.keep !== true) {
      return true;
    }
  }
  return false;
}

export function collectEnvOrphanCandidates(input: {
  readonly table: ReadonlyArray<ObservedProcess>;
  readonly envMap: ReadonlyMap<number, ProcessEnvTags>;
  readonly deadOwnerEntries: ReadonlyArray<{ readonly entry: ProviderProcessEntry }>;
  readonly recoveringThreadSet: ReadonlySet<string>;
  readonly realStateDir: string;
  readonly ownerId: string;
  readonly platform: NodeJS.Platform;
  readonly serverPid: number;
  readonly serverPgid: number | null;
  readonly uid: number | null;
  readonly recordedAtMs: number;
}): Array<{ readonly entry: ProviderProcessEntry; readonly filePath: null }> {
  const {
    table,
    envMap,
    deadOwnerEntries,
    recoveringThreadSet,
    realStateDir,
    ownerId,
    platform,
    serverPid,
    serverPgid,
    uid,
    recordedAtMs,
  } = input;
  const protectedPids = computeProtectedPids(table, serverPid);
  const serverDescendants = computeServerDescendants(table, serverPid);
  const envExcludedPids = computeExcludedSubtreePids({
    table,
    envMap,
    expectedOwnerId: ownerId,
    protectedPids,
  });

  const alreadyCoveredPids = new Set<number>();
  for (const candidate of deadOwnerEntries) {
    const matched = resolveLiveTargetsForEntry({
      entry: candidate.entry,
      table,
      platform,
      serverPid,
      serverPgid,
      myUid: uid,
      protectedPids,
      envMap,
      expectedOwnerId: candidate.entry.ownerId ?? ownerId,
    });
    for (const pid of matched.processes.keys()) alreadyCoveredPids.add(pid);
  }

  const results: Array<{ readonly entry: ProviderProcessEntry; readonly filePath: null }> = [];
  for (const proc of table) {
    if (
      proc.zombie ||
      proc.pid <= 1 ||
      protectedPids.has(proc.pid) ||
      serverDescendants.has(proc.pid) ||
      envExcludedPids.has(proc.pid) ||
      alreadyCoveredPids.has(proc.pid)
    ) {
      continue;
    }
    if (uid !== null && proc.uid !== null && proc.uid !== uid) continue;
    if (isSystemProtectedCommand(proc.command, platform)) continue;
    const tags = envMap.get(proc.pid);
    if (
      tags === undefined ||
      tags.keep === true ||
      tags.ownerId !== ownerId ||
      tags.threadId === undefined ||
      !recoveringThreadSet.has(tags.threadId)
    ) {
      continue;
    }
    results.push({
      filePath: null,
      entry: {
        version: 1,
        id: `env-orphan-${proc.pid}-${proc.startTime.replace(/[^A-Za-z0-9]/gu, "")}`,
        stateDir: realStateDir,
        ownerId,
        owner: { pid: 0, startTime: "" },
        root: toRecordedProcess(proc),
        ownsRootGroup:
          proc.pgid !== null &&
          proc.pgid === proc.pid &&
          (serverPgid === null || proc.pgid !== serverPgid),
        groups: [],
        descendants: [],
        threadId: tags.threadId,
        shared: false,
        recordedAtMs,
      },
    });
  }
  return results;
}

export function isOwnerLive(
  entry: ProviderProcessEntry,
  serverPid: number,
  byPid: ReadonlyMap<number, ObservedProcess>,
  currentOwner: ObservedProcess | undefined,
): "self" | "peer" | "dead" {
  if (
    entry.owner.pid === serverPid &&
    currentOwner !== undefined &&
    entry.owner.startTime === currentOwner.startTime
  ) {
    return "self";
  }
  const liveOwner = byPid.get(entry.owner.pid);
  if (
    liveOwner !== undefined &&
    !liveOwner.zombie &&
    entry.owner.startTime.length > 0 &&
    liveOwner.startTime === entry.owner.startTime
  ) {
    return "peer";
  }
  return "dead";
}

export interface ReapRecoveryResult {
  readonly inspectedEntries: number;
  readonly clearedEntries: number;
  readonly skippedLiveOwnerEntries: number;
  readonly stoppedPids: ReadonlyArray<number>;
  readonly stoppedThreadIds: ReadonlyArray<string>;
  readonly blocked: ReadonlyArray<BlockedProviderProcess>;
  readonly isBlocked: (threadId: string, providerInstanceId?: string) => boolean;
  readonly blockedReasonFor: (threadId: string, providerInstanceId?: string) => string | undefined;
}

export function buildRecoveryResult(result: {
  readonly inspectedEntries: number;
  readonly clearedEntries: number;
  readonly skippedLiveOwnerEntries: number;
  readonly stoppedPids: ReadonlyArray<number>;
  readonly stoppedThreadIds: ReadonlyArray<string>;
  readonly blocked: ReadonlyArray<BlockedProviderProcess>;
}): ReapRecoveryResult {
  return {
    ...result,
    isBlocked: (threadId, providerInstanceId) =>
      result.blocked.some((item) => blockedMatchesThread(item, threadId, providerInstanceId)),
    blockedReasonFor: (threadId, providerInstanceId) =>
      result.blocked.find((item) => blockedMatchesThread(item, threadId, providerInstanceId))
        ?.reason,
  };
}

// ---------------------------------------------------------------------------
// Default OS host (macOS / Linux / Windows)
// ---------------------------------------------------------------------------

/**
 * Pure-.NET Windows PowerShell 5.1 process query and kill scripts with module auto-loading
 * disabled (`$PSModuleAutoLoadingPreference='None'`) and zero `Import-Module` calls.
 * Avoiding cmdlets from `CimCmdlets`, `Microsoft.PowerShell.Utility`, and
 * `Microsoft.PowerShell.Management` eliminates both the 18-33s module-analysis cache scan
 * when `PSModuleAnalysisCachePath` is absent / `LOCALAPPDATA` is fresh and execution-policy
 * failures when importing system module manifests.
 */
const windowsWmiProcessJsonScript = (wql: string): string =>
  [
    "$ErrorActionPreference='Stop'",
    "$PSModuleAutoLoadingPreference='None'",
    "try{[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)}catch{}",
    `$s=[System.Management.ManagementObjectSearcher]::new('${wql}')`,
    "$sb=[System.Text.StringBuilder]::new('[')",
    "$first=$true",
    "$inv=[System.Globalization.CultureInfo]::InvariantCulture",
    "try{",
    "foreach($p in $s.Get()){",
    "$pidVal=$p['ProcessId'];$ppidVal=$p['ParentProcessId']",
    "if($null -eq $pidVal -or $null -eq $ppidVal){continue}",
    "if(-not $first){[void]$sb.Append(',')}",
    "$first=$false",
    "$st='null'",
    "$cd=$p['CreationDate']",
    "if($null -ne $cd){$d=([string]$cd).Trim();if($d.Length -ge 25){try{" +
      "$u=[System.DateTime]::ParseExact($d.Substring(0,21),'yyyyMMddHHmmss.ffffff',$inv," +
      "([System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal));" +
      `$st='"'+$u.AddMinutes(-[int]::Parse($d.Substring(21),$inv)).ToFileTimeUtc().ToString($inv)+'"'` +
      "}catch{}}}",
    "$c=$p['CommandLine'];$cmd='\"\"'",
    "if($null -ne $c){",
    String.raw`$esc=([string]$c).Replace('\','\\').Replace('"','\"').Replace([string][char]8,'\b').Replace([string][char]12,'\f').Replace([string][char]10,'\n').Replace([string][char]13,'\r').Replace([string][char]9,'\t')`,
    String.raw`if($esc -match '[\x00-\x1f]'){$esc=[System.Text.RegularExpressions.Regex]::Replace($esc,'[\x00-\x1f]',{param($m);'\u'+([int][char]$m.Value[0]).ToString('x4')})}`,
    `$cmd='"'+$esc+'"'`,
    "}",
    `[void]$sb.Append('{"ProcessId":').Append(([uint32]$pidVal).ToString($inv)).Append(',"ParentProcessId":').Append(([uint32]$ppidVal).ToString($inv)).Append(',"Start":').Append($st).Append(',"CommandLine":').Append($cmd).Append('}')`,
    "}",
    "}finally{$s.Dispose()}",
    "[void]$sb.Append(']')",
    "[Console]::Out.WriteLine($sb.ToString())",
  ].join("\n");

const WINDOWS_PROCESS_LIST_SCRIPT = windowsWmiProcessJsonScript(
  "SELECT ProcessId,ParentProcessId,CreationDate,CommandLine FROM Win32_Process",
);

const windowsSingleProcessScript = (pid: number): string =>
  windowsWmiProcessJsonScript(
    `SELECT ProcessId,ParentProcessId,CreationDate,CommandLine FROM Win32_Process WHERE ProcessId=${Math.trunc(pid)}`,
  );

function windowsDirectKillScript(
  targets: ReadonlyArray<{ readonly pid: number; readonly startTime: string }>,
): string {
  const items = targets
    .filter((target) => /^\d+$/u.test(target.startTime))
    .map((target) => `'${Math.trunc(target.pid)}:${target.startTime}'`)
    .join(",");
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    "$PSModuleAutoLoadingPreference='None'",
    `foreach($i in @(${items})){`,
    "$f=$i.Split(':');$p=$null",
    "try{",
    "$p=[System.Diagnostics.Process]::GetProcessById([int]$f[0])",
    "$t=$p.StartTime.ToFileTimeUtc()",
    "if(($t - ($t % 10)) -eq [long]$f[1]){$p.Kill()}",
    "}catch{}finally{if($null -ne $p){$p.Dispose()}}",
    "}",
  ].join("\n");
}

/** UTF-16LE base64 for PowerShell `-EncodedCommand`, avoiding Windows command-line quoting quirks. */
function encodePowerShellScript(script: string): string {
  let binary = "";
  for (let index = 0; index < script.length; index += 1) {
    const code = script.charCodeAt(index);
    binary += String.fromCharCode(code & 0xff, code >> 8);
  }
  return btoa(binary);
}

/**
 * Arguments for headless Windows PowerShell 5.1 queries.
 * `-InputFormat None` prevents PowerShell 5.1 from blocking on redirected `NUL` stdin
 * (`stdin: "ignore"`) in non-console hosts, and `-EncodedCommand` avoids quote-escaping issues.
 */
export function windowsPowerShellArgs(script: string): ReadonlyArray<string> {
  return [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-InputFormat",
    "None",
    "-OutputFormat",
    "Text",
    "-EncodedCommand",
    encodePowerShellScript(script),
  ];
}

const processEntryToObserved = (entry: ProcessEntry): ObservedProcess => ({
  pid: entry.pid,
  ppid: entry.ppid,
  pgid: entry.pgid,
  uid: null,
  zombie: false,
  startTime: entry.started,
  command: entry.command,
});

export interface DefaultHostOptions {
  readonly processReadTimeout?: Duration.Input;
  readonly serverPid?: number;
}

export const makeDefaultHostWithOptions = (options?: DefaultHostOptions) =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const serverPid = options?.serverPid ?? process.pid;
    const processReadTimeout = options?.processReadTimeout ?? PROCESS_READ_TIMEOUT;
    const uid =
      platform !== "win32" && typeof process.getuid === "function" ? process.getuid() : null;

    const observeLinuxPidResult = (
      pid: number,
    ): Effect.Effect<
      | { readonly kind: "ok"; readonly process: ObservedProcess }
      | { readonly kind: "missing" }
      | { readonly kind: "unreadable" }
    > =>
      Effect.gen(function* () {
        const stat = yield* fs.readFileString(`/proc/${pid}/stat`).pipe(
          Effect.map((content) => ({ kind: "ok" as const, content })),
          Effect.catch((error) =>
            Effect.succeed(
              error.reason._tag === "NotFound" || error.reason._tag === "PermissionDenied"
                ? ({ kind: "missing" as const } as const)
                : ({ kind: "unreadable" as const } as const),
            ),
          ),
        );
        if (stat.kind !== "ok") return stat;
        const status = yield* fs
          .readFileString(`/proc/${pid}/status`)
          .pipe(Effect.orElseSucceed(() => undefined));
        const cmdline = yield* fs
          .readFileString(`/proc/${pid}/cmdline`)
          .pipe(Effect.orElseSucceed(() => undefined));
        const parsed = parseLinuxProcStat(pid, stat.content, status, cmdline);
        return parsed !== undefined
          ? { kind: "ok" as const, process: parsed }
          : { kind: "missing" as const };
      });

    const observeLinuxPid = (pid: number): Effect.Effect<ObservedProcess | undefined> =>
      observeLinuxPidResult(pid).pipe(
        Effect.map((res) => (res.kind === "ok" ? res.process : undefined)),
      );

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
          Effect.timeout(processReadTimeout),
          Effect.map(parseDarwinProcessTable),
          Effect.orElseSucceed(() => undefined),
        );

    const readWindowsScript = (
      script: string,
    ): Effect.Effect<ReadonlyArray<ObservedProcess> | undefined> =>
      spawner
        .string(
          ChildProcess.make(windowsPowerShellPath(), windowsPowerShellArgs(script), {
            stdin: "ignore",
            stderr: "ignore",
          }),
        )
        .pipe(
          Effect.timeout(processReadTimeout),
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
                (name) => observeLinuxPidResult(Number(name)),
                { concurrency: 16 },
              ),
            ),
            Effect.map((results) => {
              if (results.some((res) => res.kind === "unreadable")) return undefined;
              const valid: Array<ObservedProcess> = [];
              for (const res of results) {
                if (res.kind === "ok") valid.push(res.process);
              }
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
            Effect.timeout(processReadTimeout),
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

    const WINDOWS_KILL_BATCH_SIZE = 200;

    const killWindowsVerified = (
      targets: ReadonlyArray<{ readonly pid: number; readonly startTime: string }>,
    ): Effect.Effect<void> => {
      const validTargets = targets.filter((target) => /^\d+$/u.test(target.startTime));
      if (validTargets.length === 0) return Effect.void;
      const batches: Array<ReadonlyArray<{ readonly pid: number; readonly startTime: string }>> =
        [];
      for (let i = 0; i < validTargets.length; i += WINDOWS_KILL_BATCH_SIZE) {
        batches.push(validTargets.slice(i, i + WINDOWS_KILL_BATCH_SIZE));
      }
      return Effect.forEach(batches, (batch) =>
        spawner
          .string(
            ChildProcess.make(
              windowsPowerShellPath(),
              windowsPowerShellArgs(windowsDirectKillScript(batch)),
              {
                stdin: "ignore",
                stderr: "ignore",
              },
            ),
          )
          .pipe(Effect.timeout(processReadTimeout), Effect.asVoid, Effect.ignore),
      ).pipe(Effect.asVoid);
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

export const makeDefaultHost = makeDefaultHostWithOptions();

export const emptyRecoveryResult: ReapRecoveryResult = {
  inspectedEntries: 0,
  clearedEntries: 0,
  skippedLiveOwnerEntries: 0,
  stoppedPids: [],
  stoppedThreadIds: [],
  blocked: [],
  isBlocked: () => false,
  blockedReasonFor: () => undefined,
};

export function makeSharedBlockedRecord(entryId: string, reason: string): BlockedProviderProcess {
  return { entryId, rootPid: 0, survivingPids: [], shared: true, reason };
}

export interface ProviderProcessLedgerOptions {
  readonly graceMs?: number;
  readonly confirmMs?: number;
  readonly pollIntervalMs?: number;
}

export interface TrackedProviderProcessInput {
  readonly pid: number;
  readonly threadId?: string;
  readonly shared?: boolean;
  readonly providerInstanceId?: string;
}

export type ThreadClearanceResult =
  | { readonly cleared: true }
  | {
      readonly cleared: false;
      readonly reason: string;
      readonly survivingPids: ReadonlyArray<number>;
    };
