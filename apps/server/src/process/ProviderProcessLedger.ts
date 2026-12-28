/**
 * Durable ledger of local provider processes and their observed descendants.
 *
 * When the Persi server dies abruptly (`SIGABRT`, `SIGKILL`, OOM), Effect scope
 * finalizers never run. Detached provider processes (Claude, ACP runtimes,
 * OpenCode, Pi) and non-detached shared runtimes (such as Codex app-server) or
 * their tool descendants can keep running after the old server is gone.
 *
 * Each supervised spawn is recorded atomically under
 * `<stateDir>/provider-processes/<id>.json` with its owner server identity,
 * root process identity, observed descendants/groups, `threadId`, `shared`, and
 * `providerInstanceId`. On normal teardown, entries are deleted only after exit
 * is confirmed. On startup recovery, `reapBeforeRecovery` stops surviving
 * processes from dead prior servers (`SIGTERM` -> grace -> `SIGKILL` on POSIX;
 * start-time-verified kill on Windows) and confirms exit before any thread
 * resumes. Any unconfirmed survivor keeps its ledger file and blocks auto-resume
 * and replacement session opens until cleared.
 *
 * @module process/ProviderProcessLedger
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import * as ServerConfig from "../config.ts";
import {
  ProviderProcessEntrySchema,
  blockedMatchesThread,
  computeProtectedPids,
  computeServerDescendants,
  isSystemProtectedCommand,
  makeDefaultHost,
  matchesRecordedProcess,
  resolveLiveTargetsForEntry,
  toRecordedProcess,
  type BlockedProviderProcess,
  type MatchedTargets,
  type ObservedProcess,
  type PosixSignalTarget,
  type ProviderProcessEntry,
  type ProviderProcessLedgerHost,
  type RecordedProcess,
} from "./providerProcessIdentity.ts";

export {
  commandsCompatible,
  computeProtectedPids,
  isSystemProtectedCommand,
  makeDefaultHost,
  matchesRecordedProcess,
  parseDarwinProcessTable,
  parseDarwinPsEnvironments,
  parseLinuxProcStat,
  parseProcEnvironString,
  resolveLiveTargetsForEntry,
  type BlockedProviderProcess,
  type ObservedProcess,
  type OwnerIdentity,
  type PosixSignalTarget,
  type ProcessEnvTags,
  type ProviderProcessEntry,
  type ProviderProcessLedgerHost,
  type RecordedProcess,
} from "./providerProcessIdentity.ts";

const ENTRY_DIRECTORY = "provider-processes";
const ENTRY_FILE_PATTERN = /^[A-Za-z0-9._-]+\.json$/;
const MAX_PERSISTED_DESCENDANTS = 512;
const MAX_PERSISTED_GROUPS = 256;
const DEFAULT_GRACE_MS = 1_500;
const DEFAULT_CONFIRM_MS = 1_500;
const DEFAULT_POLL_INTERVAL_MS = 100;

const ProviderProcessEntryJson = Schema.fromJsonString(ProviderProcessEntrySchema);
const decodeEntry = Schema.decodeUnknownOption(ProviderProcessEntryJson);
const encodeEntry = Schema.encodeEffect(ProviderProcessEntryJson);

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

export interface TrackedProviderProcessHandle {
  /** Persists newly observed descendant PIDs and process groups when changed. */
  readonly updateDescendants: (
    descendantPids: ReadonlyArray<number>,
    groups: ReadonlyArray<number>,
  ) => Effect.Effect<void>;
  /**
   * Confirms the tracked process tree has exited and removes its ledger file.
   * If any tracked process still cannot be confirmed exited, keeps the ledger
   * file on disk and records it as blocked until cleared.
   */
  readonly forgetIfStopped: Effect.Effect<void>;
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

export type ThreadClearanceResult =
  | { readonly cleared: true }
  | {
      readonly cleared: false;
      readonly reason: string;
      readonly survivingPids: ReadonlyArray<number>;
    };

export interface ProviderProcessLedgerShape {
  readonly track: (
    input: TrackedProviderProcessInput,
  ) => Effect.Effect<TrackedProviderProcessHandle>;
  readonly reapBeforeRecovery: (input: {
    readonly recoveringThreadIds: ReadonlyArray<string>;
  }) => Effect.Effect<ReapRecoveryResult>;
  readonly isThreadBlocked: (threadId: string, providerInstanceId?: string) => boolean;
  readonly ensureClearedForThread: (input: {
    readonly threadId: string;
    readonly providerInstanceId?: string;
  }) => Effect.Effect<ThreadClearanceResult>;
}

const emptyRecoveryResult: ReapRecoveryResult = {
  inspectedEntries: 0,
  clearedEntries: 0,
  skippedLiveOwnerEntries: 0,
  stoppedPids: [],
  stoppedThreadIds: [],
  blocked: [],
  isBlocked: () => false,
  blockedReasonFor: () => undefined,
};

const noopHandle: TrackedProviderProcessHandle = {
  updateDescendants: () => Effect.void,
  forgetIfStopped: Effect.void,
};

const noopLedger: ProviderProcessLedgerShape = {
  track: () => Effect.succeed(noopHandle),
  reapBeforeRecovery: () => Effect.succeed(emptyRecoveryResult),
  isThreadBlocked: () => false,
  ensureClearedForThread: () => Effect.succeed({ cleared: true }),
};

export const ProviderProcessLedger = Context.Reference<ProviderProcessLedgerShape>(
  "specweave-studio/process/ProviderProcessLedger",
  { defaultValue: () => noopLedger },
);

export const make = Effect.fn("ProviderProcessLedger.make")(function* (input: {
  readonly stateDir: string;
  readonly host: ProviderProcessLedgerHost;
  readonly options?: ProviderProcessLedgerOptions;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { host } = input;
  const graceMs = input.options?.graceMs ?? DEFAULT_GRACE_MS;
  const confirmMs = input.options?.confirmMs ?? DEFAULT_CONFIRM_MS;
  const pollIntervalMs = Math.max(1, input.options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const sleep = host.sleep ?? ((duration: Duration.Input) => Effect.sleep(duration));
  const currentTimeMs = (): Effect.Effect<number> =>
    host.nowMs !== undefined ? Effect.sync(host.nowMs) : Clock.currentTimeMillis;

  const realStateDir = yield* fs
    .realPath(input.stateDir)
    .pipe(Effect.orElseSucceed(() => input.stateDir));
  const directory = path.join(realStateDir, ENTRY_DIRECTORY);

  let cachedOwner: ObservedProcess | undefined;
  let entrySeq = 0;

  const blockedByEntryId = new Map<
    string,
    {
      readonly entry: ProviderProcessEntry;
      readonly filePath: string | null;
      blocked: BlockedProviderProcess;
    }
  >();

  const observeSingle = (pid: number): Effect.Effect<ObservedProcess | undefined> => {
    if (host.observePid !== undefined) return host.observePid(pid);
    return host.readProcesses.pipe(Effect.map((rows) => rows?.find((row) => row.pid === pid)));
  };

  const getCurrentOwner = (): Effect.Effect<ObservedProcess | undefined> =>
    Effect.gen(function* () {
      if (cachedOwner !== undefined) return cachedOwner;
      const observed = yield* observeSingle(host.serverPid);
      if (observed !== undefined && observed.startTime.length > 0) {
        cachedOwner = observed;
      }
      return cachedOwner;
    });

  const entryFilePath = (id: string) => path.join(directory, `${id}.json`);

  const writeEntry = (entry: ProviderProcessEntry): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const encoded = yield* encodeEntry(entry);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* writeFileStringAtomically({
        filePath: entryFilePath(entry.id),
        contents: `${encoded}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      return true;
    }).pipe(Effect.orElseSucceed(() => false));

  const removeFileQuietly = (filePath: string) =>
    fs.remove(filePath, { force: true }).pipe(Effect.ignore);

  const signalPosixSafe = (target: PosixSignalTarget, signal: NodeJS.Signals) => {
    try {
      host.signalPosix(target, signal);
    } catch {
      // Already exited (ESRCH) or not ours (EPERM).
    }
  };

  const stopTargetBatch = (
    targetsByEntry: ReadonlyArray<{
      readonly entry: ProviderProcessEntry;
      readonly matched: MatchedTargets;
    }>,
    signal: NodeJS.Signals,
    stoppedPids: Set<number>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (host.platform === "win32") {
        const winTargets = new Map<number, { readonly pid: number; readonly startTime: string }>();
        for (const { matched } of targetsByEntry) {
          for (const proc of matched.processes.values()) {
            if (/^\d+$/u.test(proc.startTime)) {
              winTargets.set(proc.pid, { pid: proc.pid, startTime: proc.startTime });
              stoppedPids.add(proc.pid);
            }
          }
        }
        if (winTargets.size > 0) {
          yield* host.killWindowsVerified([...winTargets.values()]);
        }
        return;
      }

      const signalledGroups = new Set<number>();
      const signalledPids = new Set<number>();
      for (const { entry, matched } of targetsByEntry) {
        for (const pgid of matched.eligibleGroups) {
          if (signalledGroups.has(pgid)) continue;
          signalledGroups.add(pgid);
          signalPosixSafe({ kind: "group", pgid }, signal);
        }
        const ordered = [...matched.processes.values()].sort((a, b) => {
          if (a.pid === entry.root.pid) return -1;
          if (b.pid === entry.root.pid) return 1;
          return a.pid - b.pid;
        });
        for (const proc of ordered) {
          stoppedPids.add(proc.pid);
          if (proc.pgid !== null && matched.eligibleGroups.has(proc.pgid)) continue;
          if (signalledPids.has(proc.pid)) continue;
          signalledPids.add(proc.pid);
          signalPosixSafe({ kind: "process", pid: proc.pid }, signal);
        }
      }
    });

  const reapEntrySet = (
    candidates: ReadonlyArray<{
      readonly entry: ProviderProcessEntry;
      readonly filePath: string | null;
    }>,
    initialTable: ReadonlyArray<ObservedProcess>,
  ): Effect.Effect<{
    readonly clearedCount: number;
    readonly stoppedPids: ReadonlyArray<number>;
    readonly stoppedThreadIds: ReadonlyArray<string>;
    readonly blocked: ReadonlyArray<BlockedProviderProcess>;
  }> =>
    Effect.gen(function* () {
      const stoppedPids = new Set<number>();
      const stoppedThreadIds = new Set<string>();
      const rememberedByEntryId = new Map<string, Map<number, RecordedProcess>>();
      for (const candidate of candidates) {
        rememberedByEntryId.set(candidate.entry.id, new Map());
      }

      const evaluateTable = (table: ReadonlyArray<ObservedProcess>) => {
        const protectedPids = computeProtectedPids(table, host.serverPid);
        const serverPgid = table.find((row) => row.pid === host.serverPid)?.pgid ?? null;
        const active: Array<{
          readonly entry: ProviderProcessEntry;
          readonly filePath: string | null;
          readonly matched: MatchedTargets;
        }> = [];
        for (const candidate of candidates) {
          const remembered = rememberedByEntryId.get(candidate.entry.id)!;
          const matched = resolveLiveTargetsForEntry({
            entry: candidate.entry,
            table,
            platform: host.platform,
            serverPid: host.serverPid,
            serverPgid,
            myUid: host.uid,
            protectedPids,
            extraMatched: remembered,
          });
          for (const proc of matched.processes.values()) {
            remembered.set(proc.pid, toRecordedProcess(proc));
          }
          if (matched.processes.size > 0) {
            active.push({ ...candidate, matched });
          }
        }
        return active;
      };

      const pollUntilGone = (budgetMs: number) =>
        Effect.gen(function* () {
          const maxPolls = Math.max(1, Math.ceil(budgetMs / pollIntervalMs));
          let latestTable: ReadonlyArray<ObservedProcess> | undefined;
          let latestActive: ReturnType<typeof evaluateTable> | undefined;
          for (let attempt = 0; attempt < maxPolls; attempt += 1) {
            yield* sleep(Duration.millis(pollIntervalMs));
            latestTable = yield* host.readProcesses;
            latestActive = latestTable !== undefined ? evaluateTable(latestTable) : undefined;
            if (latestActive !== undefined && latestActive.length === 0) break;
          }
          return { table: latestTable, active: latestActive };
        });

      const initialActive = evaluateTable(initialTable);
      if (initialActive.length === 0) {
        for (const candidate of candidates) {
          if (candidate.filePath !== null) yield* removeFileQuietly(candidate.filePath);
          blockedByEntryId.delete(candidate.entry.id);
        }
        return {
          clearedCount: candidates.length,
          stoppedPids: [],
          stoppedThreadIds: [],
          blocked: [],
        };
      }

      for (const item of initialActive) {
        if (item.entry.threadId !== undefined) stoppedThreadIds.add(item.entry.threadId);
      }
      yield* stopTargetBatch(initialActive, "SIGTERM", stoppedPids);
      const afterGrace = yield* pollUntilGone(graceMs);

      let finalTable = afterGrace.table;
      let finalActive = afterGrace.active;

      if (finalActive === undefined || finalActive.length > 0) {
        yield* stopTargetBatch(finalActive ?? initialActive, "SIGKILL", stoppedPids);
        const afterKill = yield* pollUntilGone(confirmMs);
        finalTable = afterKill.table;
        finalActive = afterKill.active;
      }

      const blocked: Array<BlockedProviderProcess> = [];
      let clearedCount = 0;

      if (finalTable === undefined || finalActive === undefined) {
        for (const candidate of candidates) {
          const remembered = [...(rememberedByEntryId.get(candidate.entry.id)?.keys() ?? [])];
          const survivingPids = remembered.length > 0 ? remembered : [candidate.entry.root.pid];
          const record: BlockedProviderProcess = {
            entryId: candidate.entry.id,
            rootPid: candidate.entry.root.pid,
            survivingPids,
            ...(candidate.entry.threadId !== undefined
              ? { threadId: candidate.entry.threadId }
              : {}),
            shared: candidate.entry.shared,
            ...(candidate.entry.providerInstanceId !== undefined
              ? { providerInstanceId: candidate.entry.providerInstanceId }
              : {}),
            reason: `Could not verify exit of prior provider process(es) ${survivingPids.join(", ")}: OS process table unavailable.`,
          };
          blocked.push(record);
          blockedByEntryId.set(candidate.entry.id, {
            entry: candidate.entry,
            filePath: candidate.filePath,
            blocked: record,
          });
        }
        return {
          clearedCount,
          stoppedPids: [...stoppedPids],
          stoppedThreadIds: [...stoppedThreadIds],
          blocked,
        };
      }

      const stillActiveById = new Map(finalActive.map((item) => [item.entry.id, item] as const));
      for (const candidate of candidates) {
        const survivor = stillActiveById.get(candidate.entry.id);
        if (survivor === undefined) {
          if (candidate.filePath !== null) yield* removeFileQuietly(candidate.filePath);
          blockedByEntryId.delete(candidate.entry.id);
          clearedCount += 1;
        } else {
          const survivingPids = [...survivor.matched.processes.keys()];
          const record: BlockedProviderProcess = {
            entryId: candidate.entry.id,
            rootPid: candidate.entry.root.pid,
            survivingPids,
            ...(candidate.entry.threadId !== undefined
              ? { threadId: candidate.entry.threadId }
              : {}),
            shared: candidate.entry.shared,
            ...(candidate.entry.providerInstanceId !== undefined
              ? { providerInstanceId: candidate.entry.providerInstanceId }
              : {}),
            reason: `Prior provider process(es) ${survivingPids.join(", ")} did not exit after stop escalation.`,
          };
          blocked.push(record);
          blockedByEntryId.set(candidate.entry.id, {
            entry: candidate.entry,
            filePath: candidate.filePath,
            blocked: record,
          });
        }
      }

      return {
        clearedCount,
        stoppedPids: [...stoppedPids],
        stoppedThreadIds: [...stoppedThreadIds],
        blocked,
      };
    });

  const buildRecoveryResult = (result: {
    readonly inspectedEntries: number;
    readonly clearedEntries: number;
    readonly skippedLiveOwnerEntries: number;
    readonly stoppedPids: ReadonlyArray<number>;
    readonly stoppedThreadIds: ReadonlyArray<string>;
    readonly blocked: ReadonlyArray<BlockedProviderProcess>;
  }): ReapRecoveryResult => ({
    ...result,
    isBlocked: (threadId, providerInstanceId) =>
      result.blocked.some((item) => blockedMatchesThread(item, threadId, providerInstanceId)),
    blockedReasonFor: (threadId, providerInstanceId) =>
      result.blocked.find((item) => blockedMatchesThread(item, threadId, providerInstanceId))
        ?.reason,
  });

  const isThreadBlocked = (threadId: string, providerInstanceId?: string): boolean => {
    for (const item of blockedByEntryId.values()) {
      if (blockedMatchesThread(item.blocked, threadId, providerInstanceId)) return true;
    }
    return false;
  };

  const track = (
    trackInput: TrackedProviderProcessInput,
  ): Effect.Effect<TrackedProviderProcessHandle> =>
    Effect.gen(function* () {
      if (
        !Number.isSafeInteger(trackInput.pid) ||
        trackInput.pid <= 1 ||
        trackInput.pid === host.serverPid
      ) {
        return noopHandle;
      }
      const owner = yield* getCurrentOwner();
      if (owner === undefined) return noopHandle;
      const root = yield* observeSingle(trackInput.pid);
      if (root === undefined || root.zombie || root.startTime.length === 0) return noopHandle;

      entrySeq += 1;
      const entryId = `${trackInput.pid}-${entrySeq}-${globalThis.crypto.randomUUID().slice(0, 8)}`;
      const ownsRootGroup =
        host.platform !== "win32" &&
        root.pgid !== null &&
        root.pgid === root.pid &&
        (owner.pgid === null || root.pgid !== owner.pgid);

      let currentEntry: ProviderProcessEntry = {
        version: 1,
        id: entryId,
        stateDir: realStateDir,
        ...(host.ownerId !== undefined ? { ownerId: host.ownerId } : {}),
        owner: { pid: owner.pid, startTime: owner.startTime },
        root: toRecordedProcess(root),
        ownsRootGroup,
        groups: [],
        descendants: [],
        ...(trackInput.threadId !== undefined ? { threadId: trackInput.threadId } : {}),
        shared: trackInput.shared === true,
        ...(trackInput.providerInstanceId !== undefined
          ? { providerInstanceId: trackInput.providerInstanceId }
          : {}),
        recordedAtMs: yield* currentTimeMs(),
      };

      const written = yield* writeEntry(currentEntry);
      if (!written) return noopHandle;

      const recordedDescendants = new Map<number, RecordedProcess>();
      let recordedGroupsKey = "";
      let forgotten = false;

      const updateDescendants = (
        descendantPids: ReadonlyArray<number>,
        groups: ReadonlyArray<number>,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (forgotten) return;
          const cleanGroups = [...new Set(groups.filter((g) => Number.isSafeInteger(g) && g > 1))]
            .sort((a, b) => a - b)
            .slice(0, MAX_PERSISTED_GROUPS);
          const nextGroupsKey = cleanGroups.join(",");
          const newPids = descendantPids.filter(
            (pid) =>
              Number.isSafeInteger(pid) &&
              pid > 1 &&
              pid !== currentEntry.root.pid &&
              pid !== host.serverPid &&
              !recordedDescendants.has(pid),
          );
          if (newPids.length === 0 && nextGroupsKey === recordedGroupsKey) return;

          let changed = nextGroupsKey !== recordedGroupsKey;
          for (const pid of newPids) {
            if (recordedDescendants.size >= MAX_PERSISTED_DESCENDANTS) break;
            const observed = yield* observeSingle(pid);
            if (observed === undefined || observed.zombie || observed.startTime.length === 0) {
              continue;
            }
            if (
              host.platform !== "win32" &&
              host.uid !== null &&
              observed.uid !== null &&
              observed.uid !== host.uid
            ) {
              continue;
            }
            recordedDescendants.set(pid, toRecordedProcess(observed));
            changed = true;
          }

          if (!changed || forgotten) return;
          recordedGroupsKey = nextGroupsKey;
          currentEntry = {
            ...currentEntry,
            groups: cleanGroups,
            descendants: [...recordedDescendants.values()],
          };
          yield* writeEntry(currentEntry);
        });

      const forgetIfStopped: Effect.Effect<void> = Effect.gen(function* () {
        if (forgotten) return;
        forgotten = true;

        const toCheck: Array<RecordedProcess> = [currentEntry.root, ...currentEntry.descendants];
        const stillAlive: Array<number> = [];
        for (const recorded of toCheck) {
          const observed = yield* observeSingle(recorded.pid);
          if (matchesRecordedProcess(recorded, observed, host.platform, host.uid)) {
            stillAlive.push(recorded.pid);
          }
        }

        if (stillAlive.length === 0) {
          yield* removeFileQuietly(entryFilePath(currentEntry.id));
          blockedByEntryId.delete(currentEntry.id);
          return;
        }

        const table = yield* host.readProcesses;
        if (table === undefined) {
          const record: BlockedProviderProcess = {
            entryId: currentEntry.id,
            rootPid: currentEntry.root.pid,
            survivingPids: stillAlive,
            ...(currentEntry.threadId !== undefined ? { threadId: currentEntry.threadId } : {}),
            shared: currentEntry.shared,
            ...(currentEntry.providerInstanceId !== undefined
              ? { providerInstanceId: currentEntry.providerInstanceId }
              : {}),
            reason: `Provider process(es) ${stillAlive.join(", ")} still running after session close and OS process table could not be verified.`,
          };
          blockedByEntryId.set(currentEntry.id, {
            entry: currentEntry,
            filePath: entryFilePath(currentEntry.id),
            blocked: record,
          });
          return;
        }

        yield* reapEntrySet(
          [{ entry: currentEntry, filePath: entryFilePath(currentEntry.id) }],
          table,
        );
      });

      return { updateDescendants, forgetIfStopped };
    });

  const reapBeforeRecovery = (reapInput: {
    readonly recoveringThreadIds: ReadonlyArray<string>;
  }): Effect.Effect<ReapRecoveryResult> =>
    Effect.gen(function* () {
      const recoveringThreadSet = new Set(reapInput.recoveringThreadIds);
      const fileNames = yield* fs
        .readDirectory(directory)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      const entryFiles = fileNames
        .filter((name) => ENTRY_FILE_PATTERN.test(name))
        .map((name) => path.join(directory, name));

      if (entryFiles.length === 0 && recoveringThreadSet.size === 0) {
        return emptyRecoveryResult;
      }

      const decodedEntries: Array<{
        readonly entry: ProviderProcessEntry;
        readonly filePath: string;
      }> = [];
      for (const filePath of entryFiles) {
        const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => undefined));
        if (raw === undefined) continue;
        const decoded = decodeEntry(raw);
        if (Option.isNone(decoded)) {
          yield* removeFileQuietly(filePath);
          continue;
        }
        const entry = decoded.value;
        if (entry.stateDir !== realStateDir) {
          yield* removeFileQuietly(filePath);
          continue;
        }
        decodedEntries.push({ entry, filePath });
      }

      if (decodedEntries.length === 0 && recoveringThreadSet.size === 0) {
        return emptyRecoveryResult;
      }

      const table = yield* host.readProcesses;
      if (table === undefined) {
        if (decodedEntries.length === 0) return emptyRecoveryResult;
        const blocked: Array<BlockedProviderProcess> = [];
        for (const item of decodedEntries) {
          const record: BlockedProviderProcess = {
            entryId: item.entry.id,
            rootPid: item.entry.root.pid,
            survivingPids: [item.entry.root.pid],
            ...(item.entry.threadId !== undefined ? { threadId: item.entry.threadId } : {}),
            shared: item.entry.shared,
            ...(item.entry.providerInstanceId !== undefined
              ? { providerInstanceId: item.entry.providerInstanceId }
              : {}),
            reason: `Cannot confirm exit of recorded provider process ${item.entry.root.pid}: OS process table unreadable.`,
          };
          blocked.push(record);
          blockedByEntryId.set(item.entry.id, {
            entry: item.entry,
            filePath: item.filePath,
            blocked: record,
          });
        }
        yield* Effect.logWarning(
          "Provider process recovery could not read OS process table; blocking affected threads",
          { blockedCount: blocked.length },
        );
        return buildRecoveryResult({
          inspectedEntries: decodedEntries.length,
          clearedEntries: 0,
          skippedLiveOwnerEntries: 0,
          stoppedPids: [],
          stoppedThreadIds: [],
          blocked,
        });
      }

      const currentOwner = table.find((row) => row.pid === host.serverPid);
      if (currentOwner !== undefined && currentOwner.startTime.length > 0) {
        cachedOwner = currentOwner;
      }
      const byPid = new Map(table.map((row) => [row.pid, row]));

      let skippedLiveOwnerEntries = 0;
      let hasLivePeerOwner = false;
      const deadOwnerEntries: Array<{
        readonly entry: ProviderProcessEntry;
        readonly filePath: string | null;
      }> = [];

      for (const item of decodedEntries) {
        const { entry } = item;
        if (
          entry.owner.pid === host.serverPid &&
          currentOwner !== undefined &&
          entry.owner.startTime === currentOwner.startTime
        ) {
          skippedLiveOwnerEntries += 1;
          continue;
        }
        const liveOwner = byPid.get(entry.owner.pid);
        if (
          liveOwner !== undefined &&
          !liveOwner.zombie &&
          liveOwner.startTime === entry.owner.startTime
        ) {
          skippedLiveOwnerEntries += 1;
          hasLivePeerOwner = true;
          continue;
        }
        deadOwnerEntries.push(item);
      }

      const envCandidates: Array<{
        readonly entry: ProviderProcessEntry;
        readonly filePath: null;
      }> = [];
      if (
        host.platform !== "win32" &&
        !hasLivePeerOwner &&
        recoveringThreadSet.size > 0 &&
        host.ownerId !== undefined &&
        host.readProcessEnvironment !== undefined
      ) {
        const envMap = yield* host.readProcessEnvironment(table);
        if (envMap !== undefined) {
          const protectedPids = computeProtectedPids(table, host.serverPid);
          const serverDescendants = computeServerDescendants(table, host.serverPid);
          const serverPgid = currentOwner?.pgid ?? null;

          const alreadyCoveredPids = new Set<number>();
          for (const candidate of deadOwnerEntries) {
            const matched = resolveLiveTargetsForEntry({
              entry: candidate.entry,
              table,
              platform: host.platform,
              serverPid: host.serverPid,
              serverPgid,
              myUid: host.uid,
              protectedPids,
            });
            for (const pid of matched.processes.keys()) alreadyCoveredPids.add(pid);
          }

          for (const proc of table) {
            if (
              proc.zombie ||
              proc.pid <= 1 ||
              protectedPids.has(proc.pid) ||
              serverDescendants.has(proc.pid) ||
              alreadyCoveredPids.has(proc.pid)
            ) {
              continue;
            }
            if (host.uid !== null && proc.uid !== null && proc.uid !== host.uid) continue;
            if (isSystemProtectedCommand(proc.command, host.platform)) continue;
            const tags = envMap.get(proc.pid);
            if (
              tags === undefined ||
              tags.keep === true ||
              tags.ownerId !== host.ownerId ||
              tags.threadId === undefined ||
              !recoveringThreadSet.has(tags.threadId)
            ) {
              continue;
            }
            envCandidates.push({
              filePath: null,
              entry: {
                version: 1,
                id: `env-orphan-${proc.pid}-${proc.startTime.replace(/[^A-Za-z0-9]/gu, "")}`,
                stateDir: realStateDir,
                ownerId: host.ownerId,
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
                recordedAtMs: yield* currentTimeMs(),
              },
            });
          }
        }
      }

      const allToReap = [...deadOwnerEntries, ...envCandidates];
      if (allToReap.length === 0) {
        return buildRecoveryResult({
          inspectedEntries: decodedEntries.length,
          clearedEntries: 0,
          skippedLiveOwnerEntries,
          stoppedPids: [],
          stoppedThreadIds: [],
          blocked: [],
        });
      }

      const outcome = yield* reapEntrySet(allToReap, table);
      if (outcome.stoppedPids.length > 0 || outcome.blocked.length > 0) {
        yield* Effect.logInfo("Completed startup provider process ledger recovery", {
          inspectedEntries: decodedEntries.length,
          envOrphans: envCandidates.length,
          clearedEntries: outcome.clearedCount,
          stoppedPids: outcome.stoppedPids,
          blockedCount: outcome.blocked.length,
        });
      }

      return buildRecoveryResult({
        inspectedEntries: decodedEntries.length + envCandidates.length,
        clearedEntries: outcome.clearedCount,
        skippedLiveOwnerEntries,
        stoppedPids: outcome.stoppedPids,
        stoppedThreadIds: outcome.stoppedThreadIds,
        blocked: outcome.blocked,
      });
    });

  const ensureClearedForThread = (check: {
    readonly threadId: string;
    readonly providerInstanceId?: string;
  }): Effect.Effect<ThreadClearanceResult> =>
    Effect.gen(function* () {
      if (blockedByEntryId.size === 0) return { cleared: true } as const;
      const matching = [...blockedByEntryId.values()].filter((item) =>
        blockedMatchesThread(item.blocked, check.threadId, check.providerInstanceId),
      );
      if (matching.length === 0) return { cleared: true } as const;

      const table = yield* host.readProcesses;
      if (table === undefined) {
        const survivingPids = [...new Set(matching.flatMap((item) => item.blocked.survivingPids))];
        return {
          cleared: false,
          reason:
            matching[0]?.blocked.reason ??
            `Prior provider process(es) ${survivingPids.join(", ")} could not be confirmed exited.`,
          survivingPids,
        } as const;
      }

      const outcome = yield* reapEntrySet(
        matching.map((item) => ({ entry: item.entry, filePath: item.filePath })),
        table,
      );
      if (outcome.blocked.length === 0) return { cleared: true } as const;

      const survivingPids = [...new Set(outcome.blocked.flatMap((item) => item.survivingPids))];
      return {
        cleared: false,
        reason: outcome.blocked.map((item) => item.reason).join(" "),
        survivingPids,
      } as const;
    });

  return ProviderProcessLedger.of({
    track,
    reapBeforeRecovery,
    isThreadBlocked,
    ensureClearedForThread,
  });
});

export const layer = Layer.effect(
  ProviderProcessLedger,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const host = yield* makeDefaultHost;
    return yield* make({ stateDir: config.stateDir, host });
  }),
);
