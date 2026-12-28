/**
 * Shared state records, filesystem I/O, and process-signaling helpers for
 * `ProviderProcessLedger`.
 *
 * @module process/providerProcessLedgerState
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import {
  ProviderProcessEntrySchema,
  blockedMatchesThread,
  computeProtectedPids,
  isOwnerLive,
  isOwnerlessNonShared,
  makeEntryBlockedRecord,
  mergeEntryDescendants,
  resolveLiveTargetsForEntry,
  type BlockedProviderProcess,
  type MatchedTargets,
  type ObservedProcess,
  type PosixSignalTarget,
  type ProcessEnvTags,
  type ProviderProcessEntry,
  type ProviderProcessLedgerHost,
  type RecordedProcess,
} from "./providerProcessIdentity.ts";

export const ENTRY_DIRECTORY = "provider-processes";
export const ENTRY_FILE_PATTERN = /^[A-Za-z0-9._-]+\.json$/;
export const MAX_PERSISTED_DESCENDANTS = 512;
export const MAX_PERSISTED_GROUPS = 256;
export const DEFAULT_GRACE_MS = 1_500;
export const DEFAULT_CONFIRM_MS = 1_500;
export const DEFAULT_POLL_INTERVAL_MS = 100;

const ProviderProcessEntryJson = Schema.fromJsonString(ProviderProcessEntrySchema);
export const decodeEntry = Schema.decodeUnknownOption(ProviderProcessEntryJson);
export const encodeEntry = Schema.encodeEffect(ProviderProcessEntryJson);

export type BlockedLedgerRecord =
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

export interface ReapCandidate {
  readonly entry: ProviderProcessEntry;
  readonly filePath: string | null;
  readonly fromClose: boolean;
}

export function isWindowsUnreadableDeferral(
  item: BlockedLedgerRecord,
  platform: NodeJS.Platform,
): boolean {
  return (
    platform === "win32" &&
    (item.kind === "entry" || item.kind === "unobserved-pid") &&
    item.unverifiedUnreadableTable
  );
}

export function hasRelevantBlockedRecord(
  blockedByEntryId: ReadonlyMap<string, BlockedLedgerRecord>,
  threadId: string,
  providerInstanceId?: string,
): boolean {
  if (blockedByEntryId.size === 0) return false;
  for (const item of blockedByEntryId.values()) {
    if (
      blockedMatchesThread(item.blocked, threadId, providerInstanceId) ||
      isOwnerlessNonShared(item.blocked)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Records `stopAttempted: true` when an in-flight stop attempt is interrupted
 * (including one recovering an entry from an unreadable file or directory) so
 * a follow-up open on Windows treats a surviving process as a repeat attempt
 * without exposing an in-flight healthy close as an earlier failed stop.
 */
export function recordInterruptedStopAttempt(input: {
  readonly blockedByEntryId: Map<string, BlockedLedgerRecord>;
  readonly item: {
    readonly entry: ProviderProcessEntry;
    readonly filePath: string | null;
    readonly fromClose?: boolean;
    readonly matched: MatchedTargets;
  };
}): void {
  const { blockedByEntryId, item } = input;
  const cur = blockedByEntryId.get(item.entry.id);
  if (cur?.kind === "entry") {
    if (!cur.stopAttempted) {
      blockedByEntryId.set(item.entry.id, { ...cur, stopAttempted: true });
    }
    return;
  }
  if (cur !== undefined) return;

  const survivingPids = [...item.matched.processes.keys()];
  const pendingRecord = makeEntryBlockedRecord(
    item.entry,
    survivingPids,
    `Stop attempt interrupted for prior provider process(es) ${survivingPids.join(", ")}.`,
  );
  blockedByEntryId.set(item.entry.id, {
    kind: "entry",
    entry: item.entry,
    filePath: item.filePath,
    fromClose: item.fromClose === true,
    unverifiedUnreadableTable: true,
    stopAttempted: true,
    blocked: pendingRecord,
  });
}

/**
 * Inspects matching records present at the end of `ensureClearedForThreadImpl`.
 * Non-deferral records block immediately; newly added matching Windows deferrals
 * (for example from a concurrent `forgetIfStopped`) are evaluated against the
 * already-read live process table without deleting deferrals absent from that table.
 */
export function collectLateMatchingBlockersAndReaps(input: {
  readonly liveMatching: ReadonlyArray<readonly [string, BlockedLedgerRecord]>;
  readonly visitedEntryIds: Set<string>;
  readonly blockedByEntryId: Map<string, BlockedLedgerRecord>;
  readonly table: ReadonlyArray<ObservedProcess>;
  readonly byPid: ReadonlyMap<number, ObservedProcess>;
  readonly currentOwner: ObservedProcess | undefined;
  readonly host: ProviderProcessLedgerHost;
  readonly envMap: ReadonlyMap<number, ProcessEnvTags> | undefined;
}): {
  readonly stillBlocked: Array<BlockedProviderProcess>;
  readonly lateDeadToReap: Array<ReapCandidate>;
} {
  const stillBlocked: Array<BlockedProviderProcess> = [];
  const lateDeadToReap: Array<ReapCandidate> = [];
  let protectedPids: ReadonlySet<number> | undefined;

  for (const [entryId] of input.liveMatching) {
    const item = input.blockedByEntryId.get(entryId);
    if (item === undefined) continue;
    if (!isWindowsUnreadableDeferral(item, input.host.platform)) {
      stillBlocked.push(item.blocked);
      continue;
    }
    if (input.visitedEntryIds.has(entryId)) continue;
    input.visitedEntryIds.add(entryId);

    if (item.kind === "unobserved-pid") {
      const live = input.byPid.get(item.pid);
      if (
        live !== undefined &&
        !live.zombie &&
        (item.startTime === undefined || live.startTime === item.startTime)
      ) {
        const confirmedBlocked: BlockedProviderProcess = {
          ...item.blocked,
          reason: `Unobserved provider process ${item.pid} is still running after session close.`,
        };
        input.blockedByEntryId.set(entryId, {
          ...item,
          ...(live.startTime.length > 0 ? { startTime: live.startTime } : {}),
          unverifiedUnreadableTable: false,
          blocked: confirmedBlocked,
        });
        if (!isOwnerlessNonShared(confirmedBlocked)) stillBlocked.push(confirmedBlocked);
      }
      continue;
    }

    if (item.kind === "entry") {
      if (
        !item.fromClose &&
        isOwnerLive(item.entry, input.host.serverPid, input.byPid, input.currentOwner) !== "dead"
      ) {
        continue;
      }
      protectedPids ??= computeProtectedPids(input.table, input.host.serverPid);
      const expectedOwnerId = item.entry.ownerId ?? input.host.ownerId;
      const matched = resolveLiveTargetsForEntry({
        entry: item.entry,
        table: input.table,
        platform: input.host.platform,
        serverPid: input.host.serverPid,
        serverPgid: input.currentOwner?.pgid ?? null,
        myUid: input.host.uid,
        protectedPids,
        ...(input.envMap !== undefined ? { envMap: input.envMap } : {}),
        ...(expectedOwnerId !== undefined ? { expectedOwnerId } : {}),
      });
      if (matched.processes.size > 0) {
        lateDeadToReap.push({
          entry: item.entry,
          filePath: item.filePath,
          fromClose: item.fromClose,
        });
      }
    }
  }

  return { stillBlocked, lateDeadToReap };
}

export function writeLedgerEntryFile(input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly directory: string;
  readonly filePath: string;
  readonly entry: ProviderProcessEntry;
}): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const encoded = yield* encodeEntry(input.entry);
    yield* input.fs.makeDirectory(input.directory, { recursive: true });
    yield* writeFileStringAtomically({
      filePath: input.filePath,
      contents: `${encoded}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, input.fs),
      Effect.provideService(Path.Path, input.path),
    );
    return true;
  }).pipe(Effect.orElseSucceed(() => false));
}

export function removeLedgerFileQuietly(
  fs: FileSystem.FileSystem,
  filePath: string,
): Effect.Effect<void> {
  return fs.remove(filePath, { force: true }).pipe(Effect.ignore);
}

export function signalPosixSafe(
  host: ProviderProcessLedgerHost,
  target: PosixSignalTarget,
  signal: NodeJS.Signals,
): void {
  try {
    host.signalPosix(target, signal);
  } catch {
    // Already exited (ESRCH) or not ours (EPERM).
  }
}

export function stopTargetBatch(
  host: ProviderProcessLedgerHost,
  targetsByEntry: ReadonlyArray<{
    readonly entry: ProviderProcessEntry;
    readonly matched: MatchedTargets;
  }>,
  signal: NodeJS.Signals,
  stoppedPids: Set<number>,
): Effect.Effect<void> {
  return Effect.gen(function* () {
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
        signalPosixSafe(host, { kind: "group", pgid }, signal);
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
        signalPosixSafe(host, { kind: "process", pid: proc.pid }, signal);
      }
    }
  });
}

export function persistBlockedLedgerCandidate(input: {
  readonly blockedByEntryId: Map<string, BlockedLedgerRecord>;
  readonly writeEntry: (entry: ProviderProcessEntry) => Effect.Effect<boolean>;
  readonly entryFilePath: (id: string) => string;
  readonly candidate: {
    readonly entry: ProviderProcessEntry;
    readonly filePath: string | null;
    readonly fromClose?: boolean;
  };
  readonly record: BlockedProviderProcess;
  readonly remembered?: ReadonlyMap<number, RecordedProcess>;
  readonly unverifiedUnreadableTable?: boolean;
  readonly stopAttempted?: boolean;
  readonly initialBlocked?: BlockedLedgerRecord;
}): Effect.Effect<void> {
  return Effect.gen(function* () {
    const updatedEntry = mergeEntryDescendants(
      input.candidate.entry,
      input.remembered,
      MAX_PERSISTED_DESCENDANTS,
    );
    let persistedPath = input.candidate.filePath;
    if (persistedPath === null || updatedEntry !== input.candidate.entry) {
      const ok = yield* input.writeEntry(updatedEntry);
      if (ok) persistedPath = input.entryFilePath(updatedEntry.id);
    }
    const unverifiedUnreadableTable = input.unverifiedUnreadableTable === true;
    const existingBeforeSet = input.blockedByEntryId.get(updatedEntry.id);
    if (
      unverifiedUnreadableTable &&
      existingBeforeSet !== input.initialBlocked &&
      existingBeforeSet?.kind === "entry" &&
      !existingBeforeSet.unverifiedUnreadableTable
    ) {
      return;
    }
    input.blockedByEntryId.set(updatedEntry.id, {
      kind: "entry",
      entry: updatedEntry,
      filePath: persistedPath,
      fromClose: input.candidate.fromClose === true,
      unverifiedUnreadableTable,
      ...(input.stopAttempted === true ? { stopAttempted: true } : {}),
      blocked: input.record,
    });
  });
}
