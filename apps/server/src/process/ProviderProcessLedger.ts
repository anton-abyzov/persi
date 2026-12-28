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
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import * as ServerConfig from "../config.ts";
import {
  ProviderProcessEntrySchema,
  blockedMatchesThread,
  buildRecoveryResult,
  collectEnvOrphanCandidates,
  computeProtectedPids,
  discoverLiveDescendants,
  hasLiveOwnOwnerProcess,
  isNewerSchemaVersionJson,
  isOwnerLive,
  isOwnerlessNonShared,
  isSystemProtectedCommand,
  makeDefaultHost,
  emptyRecoveryResult,
  makeEntryBlockedRecord,
  makeSharedBlockedRecord,
  mergeEntryDescendants,
  resolveLiveTargetsForEntry,
  toRecordedProcess,
  type BlockedProviderProcess,
  type MatchedTargets,
  type ObservedProcess,
  type PosixSignalTarget,
  type ProcessEnvTags,
  type ProviderProcessEntry,
  type ProviderProcessLedgerOptions,
  type ThreadClearanceResult,
  type TrackedProviderProcessInput,
  type ProviderProcessLedgerHost,
  type ReapRecoveryResult,
  type RecordedProcess,
} from "./providerProcessIdentity.ts";

export {
  commandsCompatible,
  computeProtectedPids,
  isInstalledAppCommand,
  isOsCoreSystemCommand,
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
  type ProviderProcessLedgerOptions,
  type ThreadClearanceResult,
  type TrackedProviderProcessInput,
  type ProviderProcessLedgerHost,
  type ReapRecoveryResult,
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

export interface TrackedProviderProcessHandle {
  /** Persists currently live descendant PIDs and process groups when changed, pruning exited ones. */
  readonly updateDescendants: (
    descendantPids: ReadonlyArray<number>,
    groups: ReadonlyArray<number>,
  ) => Effect.Effect<void>;
  /**
   * Samples the OS process table (or reuses a shared table snapshot) to discover/prune live
   * descendants of the tracked root (used on platforms without POSIX supervisor sampling).
   */
  readonly refreshDescendants: (table?: ReadonlyArray<ObservedProcess>) => Effect.Effect<void>;
  /**
   * Confirms the tracked process tree has exited and removes its ledger file.
   * If any tracked process still cannot be confirmed exited, keeps the ledger
   * file on disk and records it as blocked until cleared.
   */
  readonly forgetIfStopped: Effect.Effect<void>;
}

export interface ProviderProcessLedgerShape {
  readonly track: (
    input: TrackedProviderProcessInput,
  ) => Effect.Effect<TrackedProviderProcessHandle>;
  /** Reads the OS process table once so callers can share a snapshot across tracked handles. */
  readonly readProcessTable: Effect.Effect<ReadonlyArray<ObservedProcess> | undefined>;
  readonly reapBeforeRecovery: (input: {
    readonly recoveringThreadIds: ReadonlyArray<string>;
  }) => Effect.Effect<ReapRecoveryResult>;
  readonly isThreadBlocked: (threadId: string, providerInstanceId?: string) => boolean;
  readonly ensureClearedForThread: (input: {
    readonly threadId: string;
    readonly providerInstanceId?: string;
  }) => Effect.Effect<ThreadClearanceResult>;
}

const noopHandle: TrackedProviderProcessHandle = {
  updateDescendants: () => Effect.void,
  refreshDescendants: () => Effect.void,
  forgetIfStopped: Effect.void,
};

const noopLedger: ProviderProcessLedgerShape = {
  track: () => Effect.succeed(noopHandle),
  readProcessTable: Effect.succeed(undefined),
  reapBeforeRecovery: () => Effect.succeed(emptyRecoveryResult),
  isThreadBlocked: () => false,
  ensureClearedForThread: () => Effect.succeed({ cleared: true }),
};

export const ProviderProcessLedger = Context.Reference<ProviderProcessLedgerShape>(
  "specweave-studio/process/ProviderProcessLedger",
  { defaultValue: () => noopLedger },
);

type BlockedLedgerRecord =
  | {
      readonly kind: "entry";
      readonly entry: ProviderProcessEntry;
      readonly filePath: string | null;
      readonly fromClose: boolean;
      /** True when recorded solely because the OS process table could not be read (not a confirmed live survivor). */
      readonly unverifiedUnreadableTable: boolean;
      readonly stopAttempted?: boolean;
      blocked: BlockedProviderProcess;
    }
  | {
      readonly kind: "unreadable-dir";
      readonly filePath: string;
      blocked: BlockedProviderProcess;
    }
  | {
      readonly kind: "unreadable-file";
      readonly filePath: string;
      blocked: BlockedProviderProcess;
    }
  | {
      readonly kind: "unobserved-pid";
      readonly pid: number;
      readonly startTime?: string;
      readonly unverifiedUnreadableTable: boolean;
      blocked: BlockedProviderProcess;
    };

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

  const blockedByEntryId = new Map<string, BlockedLedgerRecord>();
  const recoverySemaphore = yield* Semaphore.make(1);

  const isWindowsUnreadableDeferral = (item: BlockedLedgerRecord): boolean =>
    host.platform === "win32" &&
    (item.kind === "entry" || item.kind === "unobserved-pid") &&
    item.unverifiedUnreadableTable;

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

  const persistBlockedCandidate = (
    candidate: {
      readonly entry: ProviderProcessEntry;
      readonly filePath: string | null;
      readonly fromClose?: boolean;
    },
    record: BlockedProviderProcess,
    remembered?: ReadonlyMap<number, RecordedProcess>,
    unverifiedUnreadableTable = false,
    stopAttempted = false,
    initialBlocked?: BlockedLedgerRecord,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const updatedEntry = mergeEntryDescendants(
        candidate.entry,
        remembered,
        MAX_PERSISTED_DESCENDANTS,
      );
      let persistedPath = candidate.filePath;
      if (persistedPath === null || updatedEntry !== candidate.entry) {
        const ok = yield* writeEntry(updatedEntry);
        if (ok) persistedPath = entryFilePath(updatedEntry.id);
      }
      const existingBeforeSet = blockedByEntryId.get(updatedEntry.id);
      if (
        unverifiedUnreadableTable &&
        existingBeforeSet !== initialBlocked &&
        existingBeforeSet?.kind === "entry" &&
        !existingBeforeSet.unverifiedUnreadableTable
      ) {
        return;
      }
      blockedByEntryId.set(updatedEntry.id, {
        kind: "entry",
        entry: updatedEntry,
        filePath: persistedPath,
        fromClose: candidate.fromClose === true,
        unverifiedUnreadableTable,
        ...(stopAttempted ? { stopAttempted: true } : {}),
        blocked: record,
      });
    });

  const reapEntrySet = (
    candidates: ReadonlyArray<{
      readonly entry: ProviderProcessEntry;
      readonly filePath: string | null;
      readonly fromClose?: boolean;
    }>,
    initialTable: ReadonlyArray<ObservedProcess>,
    initialEnvMap?: ReadonlyMap<number, ProcessEnvTags>,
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
      const confirmedAliveIds = new Set<string>();
      const priorStopAttemptedIds = new Set<string>();
      const initialBlockedById = new Map<string, BlockedLedgerRecord | undefined>();
      for (const candidate of candidates) {
        rememberedByEntryId.set(candidate.entry.id, new Map());
        const existing = blockedByEntryId.get(candidate.entry.id);
        initialBlockedById.set(candidate.entry.id, existing);
        if (existing?.kind === "entry") {
          if (!existing.unverifiedUnreadableTable) confirmedAliveIds.add(candidate.entry.id);
          if (existing.stopAttempted === true) priorStopAttemptedIds.add(candidate.entry.id);
        }
      }

      const evaluateTable = (
        table: ReadonlyArray<ObservedProcess>,
        envMap: ReadonlyMap<number, ProcessEnvTags> | undefined,
        remember: boolean,
      ) => {
        const protectedPids = computeProtectedPids(table, host.serverPid);
        const serverPgid = table.find((row) => row.pid === host.serverPid)?.pgid ?? null;
        const active: Array<{
          readonly entry: ProviderProcessEntry;
          readonly filePath: string | null;
          readonly fromClose?: boolean;
          readonly matched: MatchedTargets;
        }> = [];
        for (const candidate of candidates) {
          const remembered = rememberedByEntryId.get(candidate.entry.id)!;
          const expectedOwnerId = candidate.entry.ownerId ?? host.ownerId;
          const matched = resolveLiveTargetsForEntry({
            entry: candidate.entry,
            table,
            platform: host.platform,
            serverPid: host.serverPid,
            serverPgid,
            myUid: host.uid,
            protectedPids,
            extraMatched: remembered,
            ...(envMap !== undefined ? { envMap } : {}),
            ...(expectedOwnerId !== undefined ? { expectedOwnerId } : {}),
          });
          if (remember) {
            for (const proc of matched.processes.values()) {
              remembered.set(proc.pid, toRecordedProcess(proc));
            }
          }
          if (matched.processes.size > 0) {
            active.push({ ...candidate, matched });
          }
        }
        return active;
      };

      let envMap = initialEnvMap;
      if (
        envMap === undefined &&
        host.platform !== "win32" &&
        host.readProcessEnvironment !== undefined &&
        evaluateTable(initialTable, undefined, false).length > 0
      ) {
        envMap = yield* host.readProcessEnvironment(initialTable);
        if (envMap === undefined) {
          // Do not signal without checking PERSI_KEEP_PROCESS / foreign owners when an env reader failed.
          const activeWithoutEnv = evaluateTable(initialTable, undefined, true);
          const blocked: Array<BlockedProviderProcess> = [];
          for (const item of activeWithoutEnv) {
            const survivingPids = [...item.matched.processes.keys()];
            const record = makeEntryBlockedRecord(
              item.entry,
              survivingPids,
              `Could not read process environments to verify kept or foreign-owner processes before stopping ${survivingPids.join(", ")}.`,
            );
            blocked.push(record);
            yield* persistBlockedCandidate(item, record, rememberedByEntryId.get(item.entry.id));
          }
          return { clearedCount: 0, stoppedPids: [], stoppedThreadIds: [], blocked };
        }
      }

      const pollUntilGone = (budgetMs: number) =>
        Effect.gen(function* () {
          const startMs = yield* currentTimeMs();
          const deadlineMs = startMs + budgetMs;
          const maxPolls = Math.max(1, Math.ceil(budgetMs / pollIntervalMs));
          let latestTable: ReadonlyArray<ObservedProcess> | undefined;
          let latestActive: ReturnType<typeof evaluateTable> | undefined;
          for (let attempt = 0; attempt < maxPolls; attempt += 1) {
            yield* sleep(Duration.millis(pollIntervalMs));
            latestTable = yield* host.readProcesses;
            latestActive =
              latestTable !== undefined ? evaluateTable(latestTable, envMap, true) : undefined;
            if (latestActive !== undefined) {
              const activeIds = new Set(latestActive.map((item) => item.entry.id));
              for (const candidate of candidates) {
                if (activeIds.has(candidate.entry.id)) confirmedAliveIds.add(candidate.entry.id);
                else confirmedAliveIds.delete(candidate.entry.id);
              }
              if (latestActive.length === 0) break;
            }
            const nowMs = yield* currentTimeMs();
            if (nowMs >= deadlineMs) break;
          }
          return { table: latestTable, active: latestActive };
        });

      const initialActive = evaluateTable(initialTable, envMap, true);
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

      const initialActiveIds = new Set<string>();
      for (const item of initialActive) {
        initialActiveIds.add(item.entry.id);
        if (priorStopAttemptedIds.has(item.entry.id)) confirmedAliveIds.add(item.entry.id);
        if (item.entry.threadId !== undefined) stoppedThreadIds.add(item.entry.threadId);
        const cur = blockedByEntryId.get(item.entry.id);
        if (cur?.kind === "entry" && !cur.stopAttempted) {
          const marked: BlockedLedgerRecord = { ...cur, stopAttempted: true };
          blockedByEntryId.set(item.entry.id, marked);
          if (initialBlockedById.get(item.entry.id) === cur) {
            initialBlockedById.set(item.entry.id, marked);
          }
        }
      }
      yield* stopTargetBatch(initialActive, "SIGTERM", stoppedPids);
      const afterGrace = yield* pollUntilGone(graceMs);

      let finalTable = afterGrace.table;
      let finalActive = afterGrace.active;

      // Never send SIGKILL to stale PIDs if the post-grace OS table read failed.
      if (finalActive !== undefined && finalActive.length > 0) {
        yield* stopTargetBatch(finalActive, "SIGKILL", stoppedPids);
        const afterKill = yield* pollUntilGone(confirmMs);
        finalTable = afterKill.table;
        finalActive = afterKill.active;
      }

      const blocked: Array<BlockedProviderProcess> = [];
      let clearedCount = 0;

      if (finalTable === undefined || finalActive === undefined) {
        let deferredCount = 0;
        for (const candidate of candidates) {
          const rememberedMap = rememberedByEntryId.get(candidate.entry.id);
          const remembered = [...(rememberedMap?.keys() ?? [])];
          const survivingPids = remembered.length > 0 ? remembered : [candidate.entry.root.pid];
          const record = makeEntryBlockedRecord(
            candidate.entry,
            survivingPids,
            `Could not verify exit of prior provider process(es) ${survivingPids.join(", ")}: OS process table unavailable.`,
          );
          const latestBlocked = blockedByEntryId.get(candidate.entry.id);
          const confirmedConcurrent =
            latestBlocked !== initialBlockedById.get(candidate.entry.id) &&
            latestBlocked?.kind === "entry" &&
            !latestBlocked.unverifiedUnreadableTable;
          const deferOnWindows =
            host.platform === "win32" &&
            !confirmedAliveIds.has(candidate.entry.id) &&
            !confirmedConcurrent;
          if (!deferOnWindows) blocked.push(record);
          else deferredCount += 1;
          const attempted =
            initialActiveIds.has(candidate.entry.id) ||
            priorStopAttemptedIds.has(candidate.entry.id);
          yield* persistBlockedCandidate(
            candidate,
            record,
            rememberedMap,
            deferOnWindows,
            attempted,
            initialBlockedById.get(candidate.entry.id),
          );
        }
        if (deferredCount > 0) {
          yield* Effect.logWarning(
            "Windows post-stop verification could not read OS process table; deferring check instead of blocking session open",
            { deferredCount },
          );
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
          const record = makeEntryBlockedRecord(
            candidate.entry,
            survivingPids,
            `Prior provider process(es) ${survivingPids.join(", ")} did not exit after stop escalation.`,
          );
          blocked.push(record);
          yield* persistBlockedCandidate(
            candidate,
            record,
            rememberedByEntryId.get(candidate.entry.id),
            false,
            true,
          );
        }
      }

      return {
        clearedCount,
        stoppedPids: [...stoppedPids],
        stoppedThreadIds: [...stoppedThreadIds],
        blocked,
      };
    });

  const isThreadBlocked = (threadId: string, providerInstanceId?: string): boolean => {
    for (const item of blockedByEntryId.values()) {
      if (isWindowsUnreadableDeferral(item)) continue;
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

      const opLock = yield* Semaphore.make(1);
      const recordedDescendants = new Map<number, RecordedProcess>();
      let currentEntry: ProviderProcessEntry | undefined;
      let persisted = false;
      let dirty = false;
      let recordedGroupsKey = "";
      let forgotten = false;

      const buildEntry = (
        owner: ObservedProcess,
        root: ObservedProcess,
      ): Effect.Effect<ProviderProcessEntry> =>
        Effect.gen(function* () {
          entrySeq += 1;
          const recordedAtMs = yield* currentTimeMs();
          const entryId = `${trackInput.pid}-${host.serverPid}-${entrySeq}-${recordedAtMs}`;
          const ownsRootGroup =
            host.platform !== "win32" &&
            root.pgid !== null &&
            root.pgid === root.pid &&
            (owner.pgid === null || root.pgid !== owner.pgid);
          return {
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
            recordedAtMs,
          };
        });

      const ensureInitializedFromSingle = (): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (currentEntry !== undefined) return true;
          const owner = yield* getCurrentOwner();
          if (owner === undefined) return false;
          const root = yield* observeSingle(trackInput.pid);
          if (root === undefined || root.zombie || root.startTime.length === 0) return false;
          currentEntry = yield* buildEntry(owner, root);
          dirty = true;
          return true;
        });

      const persistCurrent = (nextGroupsKey: string, nextEntry: ProviderProcessEntry) =>
        Effect.gen(function* () {
          const ok = yield* writeEntry(nextEntry);
          if (ok) {
            currentEntry = nextEntry;
            persisted = true;
            dirty = false;
            recordedGroupsKey = nextGroupsKey;
          } else {
            dirty = true;
            yield* Effect.logWarning(
              "Failed to write provider process ledger entry; will retry on next sample",
              { pid: trackInput.pid, entryId: nextEntry.id, threadId: trackInput.threadId },
            );
          }
          return ok;
        });

      const initialized = yield* ensureInitializedFromSingle();
      if (initialized && currentEntry !== undefined) {
        yield* persistCurrent("", currentEntry);
      } else {
        yield* Effect.logWarning(
          "Could not observe spawned provider process for ledger; will retry on next sample",
          { pid: trackInput.pid, threadId: trackInput.threadId },
        );
      }

      const updateDescendants = (
        descendantPids: ReadonlyArray<number>,
        groups: ReadonlyArray<number>,
      ): Effect.Effect<void> =>
        opLock.withPermits(1)(
          Effect.gen(function* () {
            if (forgotten) return;
            if (currentEntry === undefined) {
              const ready = yield* ensureInitializedFromSingle();
              if (!ready || currentEntry === undefined) return;
            }
            const cleanGroups = [...new Set(groups.filter((g) => Number.isSafeInteger(g) && g > 1))]
              .sort((a, b) => a - b)
              .slice(0, MAX_PERSISTED_GROUPS);
            const nextGroupsKey = cleanGroups.join(",");
            const livePidSet = new Set(
              descendantPids.filter(
                (pid) =>
                  Number.isSafeInteger(pid) &&
                  pid > 1 &&
                  pid !== currentEntry!.root.pid &&
                  pid !== host.serverPid,
              ),
            );

            let changed = !persisted || dirty || nextGroupsKey !== recordedGroupsKey;

            for (const existingPid of recordedDescendants.keys()) {
              if (!livePidSet.has(existingPid)) {
                recordedDescendants.delete(existingPid);
                changed = true;
              }
            }

            for (const pid of livePidSet) {
              if (recordedDescendants.has(pid)) continue;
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
              if (isSystemProtectedCommand(observed.command, host.platform)) continue;
              recordedDescendants.set(pid, toRecordedProcess(observed));
              changed = true;
            }

            if (!changed || forgotten) return;
            const nextEntry: ProviderProcessEntry = {
              ...currentEntry,
              groups: cleanGroups,
              descendants: [...recordedDescendants.values()],
            };
            yield* persistCurrent(nextGroupsKey, nextEntry);
          }),
        );

      const refreshDescendants = (
        prefetchedTable?: ReadonlyArray<ObservedProcess>,
      ): Effect.Effect<void> =>
        opLock.withPermits(1)(
          Effect.gen(function* () {
            if (forgotten) return;
            const table = prefetchedTable ?? (yield* host.readProcesses);
            if (table === undefined) return;
            const byPid = new Map(table.map((row) => [row.pid, row]));
            const liveOwner = byPid.get(host.serverPid);
            if (liveOwner !== undefined && liveOwner.startTime.length > 0) {
              cachedOwner = liveOwner;
            }
            if (currentEntry === undefined) {
              const owner = cachedOwner ?? liveOwner;
              const root = byPid.get(trackInput.pid);
              if (
                owner === undefined ||
                root === undefined ||
                root.zombie ||
                root.startTime.length === 0
              ) {
                return;
              }
              currentEntry = yield* buildEntry(owner, root);
              dirty = true;
            }

            const discovery = discoverLiveDescendants({
              entry: currentEntry,
              recordedDescendants,
              table,
              byPid,
              platform: host.platform,
              serverPid: host.serverPid,
              uid: host.uid,
              maxDescendants: MAX_PERSISTED_DESCENDANTS,
            });
            if ((!persisted || dirty || discovery.changed) && !forgotten) {
              recordedDescendants.clear();
              for (const [pid, rec] of discovery.descendants) {
                recordedDescendants.set(pid, rec);
              }
              const nextEntry: ProviderProcessEntry = {
                ...currentEntry,
                root: discovery.nextRoot,
                descendants: [...recordedDescendants.values()],
              };
              yield* persistCurrent(recordedGroupsKey, nextEntry);
            }
          }),
        );

      const forgetIfStopped: Effect.Effect<void> = opLock.withPermits(1)(
        Effect.gen(function* () {
          if (forgotten) return;
          forgotten = true;

          const table = yield* host.readProcesses;
          if (currentEntry === undefined) {
            const ownerless =
              trackInput.shared !== true &&
              trackInput.threadId === undefined &&
              trackInput.providerInstanceId === undefined;
            if (table === undefined && host.platform === "win32" && ownerless) {
              yield* Effect.logWarning(
                "Could not verify Windows ownerless provider exit after session close because OS process table was unreadable",
                { pid: trackInput.pid },
              );
              return;
            }
            const liveUnobserved = table?.find((row) => row.pid === trackInput.pid);
            const stillRunning =
              liveUnobserved !== undefined &&
              !liveUnobserved.zombie &&
              (host.platform === "win32" ||
                host.uid === null ||
                liveUnobserved.uid === null ||
                liveUnobserved.uid === host.uid);
            if (table === undefined || stillRunning) {
              entrySeq += 1;
              const entryId = `unobserved-${trackInput.pid}-${host.serverPid}-${entrySeq}`;
              const record: BlockedProviderProcess = {
                entryId,
                rootPid: trackInput.pid,
                survivingPids: [trackInput.pid],
                ...(trackInput.threadId !== undefined ? { threadId: trackInput.threadId } : {}),
                shared: trackInput.shared === true,
                ...(trackInput.providerInstanceId !== undefined
                  ? { providerInstanceId: trackInput.providerInstanceId }
                  : {}),
                reason:
                  table === undefined
                    ? `Could not verify exit of provider process ${trackInput.pid} after session close: OS process table unreadable.`
                    : `Unobserved provider process ${trackInput.pid} is still running after session close.`,
              };
              blockedByEntryId.set(entryId, {
                kind: "unobserved-pid",
                pid: trackInput.pid,
                ...(liveUnobserved !== undefined && liveUnobserved.startTime.length > 0
                  ? { startTime: liveUnobserved.startTime }
                  : {}),
                unverifiedUnreadableTable: table === undefined,
                blocked: record,
              });
              yield* Effect.logWarning(
                table === undefined
                  ? "Could not verify provider exit after session close because OS process table was unreadable"
                  : "Blocking thread because an unobserved provider pid is still running after session close",
                { pid: trackInput.pid, threadId: trackInput.threadId },
              );
            }
            return;
          }

          if (table === undefined) {
            let persistedPath: string | null = persisted ? entryFilePath(currentEntry.id) : null;
            if (!persisted) {
              const ok = yield* writeEntry(currentEntry);
              if (ok) {
                persisted = true;
                persistedPath = entryFilePath(currentEntry.id);
              }
            }
            const candidatePids = [
              currentEntry.root.pid,
              ...currentEntry.descendants.map((d) => d.pid),
            ];
            const record = makeEntryBlockedRecord(
              currentEntry,
              candidatePids,
              `Could not verify exit of provider process(es) ${candidatePids.join(", ")} after session close: OS process table unreadable.`,
            );
            blockedByEntryId.set(currentEntry.id, {
              kind: "entry",
              entry: currentEntry,
              filePath: persistedPath,
              fromClose: true,
              unverifiedUnreadableTable: true,
              blocked: record,
            });
            yield* Effect.logWarning(
              "Keeping provider process ledger entry because OS process table was unreadable at close",
              { entryId: currentEntry.id, pids: candidatePids, threadId: currentEntry.threadId },
            );
            return;
          }

          const protectedPids = computeProtectedPids(table, host.serverPid);
          const serverPgid = table.find((row) => row.pid === host.serverPid)?.pgid ?? null;
          const expectedOwnerId = currentEntry.ownerId ?? host.ownerId;
          const matched = resolveLiveTargetsForEntry({
            entry: currentEntry,
            table,
            platform: host.platform,
            serverPid: host.serverPid,
            serverPgid,
            myUid: host.uid,
            protectedPids,
            ...(expectedOwnerId !== undefined ? { expectedOwnerId } : {}),
          });

          if (matched.processes.size === 0) {
            if (persisted) yield* removeFileQuietly(entryFilePath(currentEntry.id));
            blockedByEntryId.delete(currentEntry.id);
            return;
          }

          yield* reapEntrySet(
            [
              {
                entry: currentEntry,
                filePath: persisted ? entryFilePath(currentEntry.id) : null,
                fromClose: true,
              },
            ],
            table,
          );
        }),
      );

      return { updateDescendants, refreshDescendants, forgetIfStopped };
    });

  const reapBeforeRecoveryImpl = (reapInput: {
    readonly recoveringThreadIds: ReadonlyArray<string>;
  }): Effect.Effect<ReapRecoveryResult> =>
    Effect.gen(function* () {
      const recoveringThreadSet = new Set(reapInput.recoveringThreadIds);
      const unreadableBlocked: Array<BlockedProviderProcess> = [];

      const blockUnreadableDir = (action: "inspect" | "read") => {
        const record = makeSharedBlockedRecord(
          "unreadable-ledger-directory",
          `Cannot ${action} provider process ledger directory ${directory}; withholding recovery until readable.`,
        );
        unreadableBlocked.push(record);
        blockedByEntryId.set(record.entryId, {
          kind: "unreadable-dir",
          filePath: directory,
          blocked: record,
        });
        return Effect.logWarning(
          `Provider process ledger directory could not be ${action === "inspect" ? "inspected" : "read"}; blocking recovery`,
          { directory },
        );
      };
      const dirExists = yield* fs.exists(directory).pipe(Effect.orElseSucceed(() => undefined));
      let entryFiles: Array<string> = [];
      if (dirExists === undefined) {
        yield* blockUnreadableDir("inspect");
      } else if (dirExists) {
        const fileNames = yield* fs
          .readDirectory(directory)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (fileNames === undefined) {
          yield* blockUnreadableDir("read");
        } else {
          blockedByEntryId.delete("unreadable-ledger-directory");
          entryFiles = fileNames
            .filter((name) => ENTRY_FILE_PATTERN.test(name))
            .map((name) => path.join(directory, name));
        }
      } else {
        blockedByEntryId.delete("unreadable-ledger-directory");
      }

      if (
        entryFiles.length === 0 &&
        unreadableBlocked.length === 0 &&
        recoveringThreadSet.size === 0
      ) {
        return emptyRecoveryResult;
      }

      const decodedEntries: Array<{
        readonly entry: ProviderProcessEntry;
        readonly filePath: string;
      }> = [];
      for (const filePath of entryFiles) {
        const fileName = path.basename(filePath);
        const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => undefined));
        if (raw === undefined) {
          const stillExists = yield* fs
            .exists(filePath)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (stillExists === false) continue;
          const record = makeSharedBlockedRecord(
            `unreadable-file:${fileName}`,
            `Cannot read provider process ledger file ${filePath}; keeping file and withholding recovery.`,
          );
          unreadableBlocked.push(record);
          blockedByEntryId.set(record.entryId, {
            kind: "unreadable-file",
            filePath,
            blocked: record,
          });
          yield* Effect.logWarning(
            "Provider process ledger file could not be read; keeping file and blocking recovery",
            { filePath },
          );
          continue;
        }
        const decoded = decodeEntry(raw);
        if (Option.isNone(decoded)) {
          const record = makeSharedBlockedRecord(
            `undecodable-file:${fileName}`,
            `Cannot decode provider process ledger file ${filePath} (corrupt or newer schema version); keeping file and withholding recovery.`,
          );
          unreadableBlocked.push(record);
          blockedByEntryId.set(record.entryId, {
            kind: "unreadable-file",
            filePath,
            blocked: record,
          });
          yield* Effect.logWarning(
            "Provider process ledger file could not be decoded; keeping file and blocking recovery",
            { filePath },
          );
          continue;
        }
        const entry = decoded.value;
        if (entry.stateDir !== realStateDir) {
          yield* removeFileQuietly(filePath);
          continue;
        }
        decodedEntries.push({ entry, filePath });
      }

      if (
        decodedEntries.length === 0 &&
        unreadableBlocked.length === 0 &&
        recoveringThreadSet.size === 0
      ) {
        return emptyRecoveryResult;
      }

      const table = yield* host.readProcesses;
      if (table === undefined) {
        if (decodedEntries.length === 0 && unreadableBlocked.length === 0) {
          return emptyRecoveryResult;
        }
        const blocked: Array<BlockedProviderProcess> = [...unreadableBlocked];
        for (const item of decodedEntries) {
          const record = makeEntryBlockedRecord(
            item.entry,
            [item.entry.root.pid],
            `Cannot confirm exit of recorded provider process ${item.entry.root.pid}: OS process table unreadable.`,
          );
          if (host.platform !== "win32") blocked.push(record);
          blockedByEntryId.set(item.entry.id, {
            kind: "entry",
            entry: item.entry,
            filePath: item.filePath,
            fromClose: false,
            unverifiedUnreadableTable: true,
            blocked: record,
          });
        }
        yield* Effect.logWarning(
          host.platform === "win32"
            ? "Windows provider process recovery could not read OS process table; deferring check until session open"
            : "Provider process recovery could not read OS process table; blocking affected threads",
          {
            blockedCount: blocked.length,
            deferredCount: host.platform === "win32" ? decodedEntries.length : 0,
          },
        );
        return buildRecoveryResult({
          inspectedEntries: decodedEntries.length + unreadableBlocked.length,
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
        const ownerState = isOwnerLive(item.entry, host.serverPid, byPid, currentOwner);
        if (ownerState === "self") {
          skippedLiveOwnerEntries += 1;
          continue;
        }
        if (ownerState === "peer") {
          skippedLiveOwnerEntries += 1;
          hasLivePeerOwner = true;
          continue;
        }
        deadOwnerEntries.push(item);
      }

      const shouldScanEnv =
        host.platform !== "win32" &&
        !hasLivePeerOwner &&
        unreadableBlocked.length === 0 &&
        recoveringThreadSet.size > 0 &&
        host.ownerId !== undefined &&
        host.readProcessEnvironment !== undefined;

      const envMap =
        host.platform !== "win32" &&
        host.readProcessEnvironment !== undefined &&
        (shouldScanEnv || deadOwnerEntries.length > 0)
          ? yield* host.readProcessEnvironment(table)
          : undefined;

      const envCandidates =
        shouldScanEnv && envMap !== undefined
          ? collectEnvOrphanCandidates({
              table,
              envMap,
              deadOwnerEntries,
              recoveringThreadSet,
              realStateDir,
              ownerId: host.ownerId!,
              platform: host.platform,
              serverPid: host.serverPid,
              serverPgid: currentOwner?.pgid ?? null,
              uid: host.uid,
              recordedAtMs: yield* currentTimeMs(),
            })
          : [];

      const allToReap = [...deadOwnerEntries, ...envCandidates];
      if (allToReap.length === 0) {
        return buildRecoveryResult({
          inspectedEntries: decodedEntries.length + unreadableBlocked.length,
          clearedEntries: 0,
          skippedLiveOwnerEntries,
          stoppedPids: [],
          stoppedThreadIds: [],
          blocked: unreadableBlocked,
        });
      }

      const outcome = yield* reapEntrySet(allToReap, table, envMap);
      const allBlocked = [...unreadableBlocked, ...outcome.blocked];
      if (outcome.stoppedPids.length > 0 || allBlocked.length > 0) {
        yield* Effect.logInfo("Completed startup provider process ledger recovery", {
          inspectedEntries: decodedEntries.length + unreadableBlocked.length,
          envOrphans: envCandidates.length,
          clearedEntries: outcome.clearedCount,
          stoppedPids: outcome.stoppedPids,
          blockedCount: allBlocked.length,
        });
      }

      return buildRecoveryResult({
        inspectedEntries: decodedEntries.length + unreadableBlocked.length + envCandidates.length,
        clearedEntries: outcome.clearedCount,
        skippedLiveOwnerEntries,
        stoppedPids: outcome.stoppedPids,
        stoppedThreadIds: outcome.stoppedThreadIds,
        blocked: allBlocked,
      });
    });

  const reapBeforeRecovery = (reapInput: {
    readonly recoveringThreadIds: ReadonlyArray<string>;
  }): Effect.Effect<ReapRecoveryResult> =>
    recoverySemaphore.withPermits(1)(reapBeforeRecoveryImpl(reapInput));

  const ensureClearedForThreadImpl = (check: {
    readonly threadId: string;
    readonly providerInstanceId?: string;
  }): Effect.Effect<ThreadClearanceResult> =>
    Effect.gen(function* () {
      if (blockedByEntryId.size === 0) return { cleared: true } as const;
      const liveMatching = () =>
        [...blockedByEntryId.entries()].filter(([, item]) =>
          blockedMatchesThread(item.blocked, check.threadId, check.providerInstanceId),
        );
      const liveOwnerless = () =>
        [...blockedByEntryId.entries()].filter(([, item]) => isOwnerlessNonShared(item.blocked));
      const initialMatching = liveMatching();
      const initialOwnerless = liveOwnerless();
      if (initialMatching.length === 0 && initialOwnerless.length === 0) {
        return { cleared: true } as const;
      }

      const table = yield* host.readProcesses;
      if (table === undefined) {
        const matching = liveMatching();
        const blocking = matching.filter(([, item]) => !isWindowsUnreadableDeferral(item));
        if (blocking.length === 0) {
          if (matching.length > 0 && host.platform === "win32") {
            yield* Effect.logWarning(
              "Allowing Windows session open because OS process table is unreadable or timed out",
              {
                threadId: check.threadId,
                providerInstanceId: check.providerInstanceId,
                deferredCount: matching.length,
              },
            );
          }
          return { cleared: true } as const;
        }
        const survivingPids = [
          ...new Set(blocking.flatMap(([, item]) => item.blocked.survivingPids)),
        ];
        return {
          cleared: false,
          reason:
            blocking[0]?.[1].blocked.reason ??
            `Prior provider process(es) ${survivingPids.join(", ")} could not be confirmed exited.`,
          survivingPids,
        } as const;
      }

      const currentOwner = table.find((row) => row.pid === host.serverPid);
      if (currentOwner !== undefined && currentOwner.startTime.length > 0) {
        cachedOwner = currentOwner;
      }
      const byPid = new Map(table.map((row) => [row.pid, row]));
      let envMapLoaded = false;
      let cachedEnvMap: ReadonlyMap<number, ProcessEnvTags> | undefined;
      const readEnvOnce = (): Effect.Effect<ReadonlyMap<number, ProcessEnvTags> | undefined> =>
        Effect.gen(function* () {
          if (envMapLoaded) return cachedEnvMap;
          envMapLoaded = true;
          if (host.platform !== "win32" && host.readProcessEnvironment !== undefined) {
            cachedEnvMap = yield* host.readProcessEnvironment(table);
          }
          return cachedEnvMap;
        });

      const deadToReap: Array<{
        readonly entry: ProviderProcessEntry;
        readonly filePath: string | null;
        readonly fromClose: boolean;
      }> = [];
      const stillBlocked: Array<BlockedProviderProcess> = [];
      const resolvedUnreadableKeys = new Set<string>();

      const inspectUnreadableFile = (
        entryId: string,
        filePath: string,
        existingBlocked?: BlockedProviderProcess,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          const raw = yield* fs
            .readFileString(filePath)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (raw === undefined) {
            const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => undefined));
            if (exists === false) {
              blockedByEntryId.delete(entryId);
              return;
            }
            const record =
              existingBlocked ??
              makeSharedBlockedRecord(
                entryId,
                `Cannot read provider process ledger file ${filePath}; keeping file and withholding recovery.`,
              );
            blockedByEntryId.set(entryId, { kind: "unreadable-file", filePath, blocked: record });
            stillBlocked.push(record);
            return;
          }

          const decoded = decodeEntry(raw);
          if (Option.isSome(decoded)) {
            const entry = decoded.value;
            if (entry.stateDir !== realStateDir) {
              blockedByEntryId.delete(entryId);
              yield* removeFileQuietly(filePath);
              return;
            }
            if (isOwnerLive(entry, host.serverPid, byPid, currentOwner) === "dead") {
              resolvedUnreadableKeys.add(entryId);
              deadToReap.push({ entry, filePath, fromClose: false });
            } else {
              blockedByEntryId.delete(entryId);
            }
            return;
          }

          if (
            !isNewerSchemaVersionJson(raw) &&
            host.platform !== "win32" &&
            host.ownerId !== undefined &&
            host.readProcessEnvironment !== undefined
          ) {
            const envMap = yield* readEnvOnce();
            if (
              envMap !== undefined &&
              !hasLiveOwnOwnerProcess({
                table,
                envMap,
                ownerId: host.ownerId,
                serverPid: host.serverPid,
                uid: host.uid,
              })
            ) {
              const quarantinePath = `${filePath}.corrupt`;
              const moved = yield* fs.rename(filePath, quarantinePath).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
              if (moved) {
                blockedByEntryId.delete(entryId);
                yield* Effect.logWarning(
                  "Quarantined corrupt provider process ledger file after confirming no owner-tagged processes remain",
                  { filePath, quarantinePath },
                );
                return;
              }
            }
          }

          const record =
            existingBlocked ??
            makeSharedBlockedRecord(
              entryId,
              `Cannot decode provider process ledger file ${filePath} (corrupt or newer schema version); keeping file and withholding recovery.`,
            );
          blockedByEntryId.set(entryId, { kind: "unreadable-file", filePath, blocked: record });
          stillBlocked.push(record);
        });

      for (const [entryId] of [...initialMatching, ...initialOwnerless]) {
        const item = blockedByEntryId.get(entryId);
        if (item === undefined) continue;
        if (item.kind === "unreadable-dir") {
          const exists = yield* fs
            .exists(item.filePath)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (exists === false) {
            blockedByEntryId.delete(entryId);
          } else if (exists === true) {
            const names = yield* fs
              .readDirectory(item.filePath)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (names === undefined) {
              stillBlocked.push(item.blocked);
            } else {
              resolvedUnreadableKeys.add(entryId);
              for (const name of names) {
                if (!ENTRY_FILE_PATTERN.test(name)) continue;
                yield* inspectUnreadableFile(
                  `unreadable-file:${name}`,
                  path.join(item.filePath, name),
                );
              }
            }
          } else {
            stillBlocked.push(item.blocked);
          }
          continue;
        }
        if (item.kind === "unreadable-file") {
          yield* inspectUnreadableFile(entryId, item.filePath, item.blocked);
          continue;
        }
        if (item.kind === "unobserved-pid") {
          const live = byPid.get(item.pid);
          if (
            live === undefined ||
            live.zombie ||
            (item.startTime !== undefined && live.startTime !== item.startTime)
          ) {
            blockedByEntryId.delete(entryId);
          } else {
            const confirmedBlocked: BlockedProviderProcess = {
              ...item.blocked,
              reason: `Unobserved provider process ${item.pid} is still running after session close.`,
            };
            blockedByEntryId.set(entryId, {
              ...item,
              ...(live.startTime.length > 0 ? { startTime: live.startTime } : {}),
              unverifiedUnreadableTable: false,
              blocked: confirmedBlocked,
            });
            if (!isOwnerlessNonShared(confirmedBlocked)) stillBlocked.push(confirmedBlocked);
          }
          continue;
        }
        // Re-check owner liveness for startup-blocked entries so an unreadable
        // startup never lets a later session open kill a live peer's provider.
        // Entries blocked by `forgetIfStopped` (fromClose=true) belong to an
        // already-closed session of this server and must still be reaped.
        if (!item.fromClose) {
          const ownerState = isOwnerLive(item.entry, host.serverPid, byPid, currentOwner);
          if (ownerState !== "dead") {
            blockedByEntryId.delete(entryId);
            continue;
          }
        }
        deadToReap.push({
          entry: item.entry,
          filePath: item.filePath,
          fromClose: item.fromClose,
        });
      }

      if (deadToReap.length > 0) {
        const outcome = yield* reapEntrySet(deadToReap, table, cachedEnvMap);
        for (const record of outcome.blocked) {
          if (!isOwnerlessNonShared(record)) stillBlocked.push(record);
        }
      }
      for (const key of resolvedUnreadableKeys) {
        if (blockedByEntryId.get(key)?.kind !== "entry") blockedByEntryId.delete(key);
      }

      if (stillBlocked.length === 0) {
        for (const [, item] of liveMatching()) {
          if (!isWindowsUnreadableDeferral(item)) stillBlocked.push(item.blocked);
        }
      }
      if (stillBlocked.length === 0) return { cleared: true } as const;

      const survivingPids = [...new Set(stillBlocked.flatMap((item) => item.survivingPids))];
      return {
        cleared: false,
        reason: stillBlocked.map((item) => item.reason).join(" "),
        survivingPids,
      } as const;
    });

  const ensureClearedForThread = (check: {
    readonly threadId: string;
    readonly providerInstanceId?: string;
  }): Effect.Effect<ThreadClearanceResult> =>
    Effect.suspend(() =>
      blockedByEntryId.size === 0
        ? Effect.succeed({ cleared: true } as const)
        : recoverySemaphore.withPermits(1)(ensureClearedForThreadImpl(check)),
    );

  return ProviderProcessLedger.of({
    track,
    readProcessTable: host.readProcesses,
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
