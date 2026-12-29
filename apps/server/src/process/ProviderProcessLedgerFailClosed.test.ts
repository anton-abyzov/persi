// @effect-diagnostics nodeBuiltinImport:off - filesystem fixtures for ledger fail-closed tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { NodeServices } from "@effect/platform-node";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { describe, expect, it } from "@effect/vitest";

import * as ProviderProcessLedger from "./ProviderProcessLedger.ts";
import type {
  ObservedProcess,
  PosixSignalTarget,
  ProcessEnvTags,
  ProviderProcessEntry,
  ProviderProcessLedgerHost,
} from "./ProviderProcessLedger.ts";

const makeTempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-ledger-fc-"));

const writeRawEntry = (stateDir: string, entry: ProviderProcessEntry) => {
  const dir = NodePath.join(stateDir, "provider-processes");
  NodeFS.mkdirSync(dir, { recursive: true });
  const filePath = NodePath.join(dir, `${entry.id}.json`);
  NodeFS.writeFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
  return filePath;
};

const readEntryFile = (stateDir: string, fileName: string): ProviderProcessEntry =>
  JSON.parse(
    NodeFS.readFileSync(NodePath.join(stateDir, "provider-processes", fileName), "utf8"),
  ) as ProviderProcessEntry;

const listEntryFiles = (stateDir: string): string[] => {
  const dir = NodePath.join(stateDir, "provider-processes");
  if (!NodeFS.existsSync(dir)) return [];
  return NodeFS.readdirSync(dir).filter((name) => name.endsWith(".json"));
};

const makeSim = (input: {
  readonly platform?: NodeJS.Platform;
  readonly serverPid?: number;
  readonly ownerId?: string;
  readonly initialTable: ReadonlyArray<ObservedProcess>;
  readonly envMap?: ReadonlyMap<number, ProcessEnvTags>;
  readonly onReadProcesses?: () => void;
  readonly onSignal?: (
    target: PosixSignalTarget,
    signal: NodeJS.Signals,
    table: Array<ObservedProcess>,
  ) => void;
  readonly onWindowsKill?: (
    targets: ReadonlyArray<{ readonly pid: number; readonly startTime: string }>,
    table: Array<ObservedProcess>,
  ) => void;
  readonly nowMs?: () => number;
}) => {
  let table: Array<ObservedProcess> = [...input.initialTable];
  let unavailable = false;
  const signals: Array<{ readonly target: PosixSignalTarget; readonly signal: NodeJS.Signals }> =
    [];
  const winKills: Array<ReadonlyArray<{ readonly pid: number; readonly startTime: string }>> = [];
  const platform = input.platform ?? "darwin";
  const serverPid = input.serverPid ?? 900;

  const host: ProviderProcessLedgerHost = {
    platform,
    serverPid,
    uid: platform === "win32" ? null : 501,
    ownerId: input.ownerId ?? "owner-fc",
    readProcesses: Effect.sync(() => {
      input.onReadProcesses?.();
      return unavailable ? undefined : [...table];
    }),
    observePid: (pid) =>
      Effect.sync(() => (unavailable ? undefined : table.find((row) => row.pid === pid))),
    ...(input.envMap !== undefined
      ? { readProcessEnvironment: () => Effect.sync(() => input.envMap) }
      : {}),
    signalPosix: (target, signal) => {
      signals.push({ target, signal });
      input.onSignal?.(target, signal, table);
    },
    killWindowsVerified: (targets) =>
      Effect.sync(() => {
        winKills.push(targets);
        input.onWindowsKill?.(targets, table);
      }),
    sleep: () => Effect.void,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  };

  return {
    host,
    signals,
    winKills,
    getTable: () => table,
    setTable: (next: ReadonlyArray<ObservedProcess>) => {
      table = [...next];
    },
    setUnavailable: (next: boolean) => {
      unavailable = next;
    },
  };
};

const START = "Sun Dec 27 23:05:00 2026";
const SERVER_ROW: ObservedProcess = {
  pid: 900,
  ppid: 1,
  pgid: 900,
  uid: 501,
  zombie: false,
  startTime: "Sun Dec 27 23:09:00 2026",
  command: "node server.mjs",
};

describe("ProviderProcessLedger fail-closed and edge-case guarantees", () => {
  it.effect(
    "keeps ledger entry and blocks thread when OS process table is unreadable during forgetIfStopped",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const sim = makeSim({
            initialTable: [
              SERVER_ROW,
              {
                pid: 200,
                ppid: 900,
                pgid: 200,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
            ],
            onSignal: (target, _signal, table) => {
              for (let i = table.length - 1; i >= 0; i -= 1) {
                const row = table[i]!;
                if (
                  (target.kind === "group" && row.pgid === target.pgid) ||
                  (target.kind === "process" && row.pid === target.pid)
                ) {
                  table.splice(i, 1);
                }
              }
            },
          });

          const ledger = yield* ProviderProcessLedger.make({
            stateDir,
            host: sim.host,
            options: { graceMs: 100, confirmMs: 100, pollIntervalMs: 50 },
          });
          const handle = yield* ledger.track({ pid: 200, threadId: "t-unreadable-close" });
          expect(listEntryFiles(stateDir)).toHaveLength(1);

          // Process is still alive, and OS process table fails at close time.
          sim.setUnavailable(true);
          yield* handle.forgetIfStopped;

          expect(listEntryFiles(stateDir)).toHaveLength(1);
          expect(ledger.isThreadBlocked("t-unreadable-close")).toBe(true);

          // Once table recovers, ensureClearedForThread stops survivor and clears the thread.
          sim.setUnavailable(false);
          const clearance = yield* ledger.ensureClearedForThread({
            threadId: "t-unreadable-close",
          });
          expect(clearance).toEqual({ cleared: true });
          expect(ledger.isThreadBlocked("t-unreadable-close")).toBe(false);
          expect(sim.signals.length).toBeGreaterThan(0);
          expect(listEntryFiles(stateDir)).toEqual([]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never signals or deletes a live peer server's provider when ensureClearedForThread runs after an unreadable startup",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          writeRawEntry(realStateDir, {
            version: 1,
            id: "200-1-peer",
            stateDir: realStateDir,
            owner: { pid: 100, startTime: "Sun Dec 27 23:00:00 2026" },
            root: {
              pid: 200,
              startTime: START,
              pgid: 200,
              command: "claude --stdio",
              uid: 501,
            },
            ownsRootGroup: true,
            groups: [],
            descendants: [],
            threadId: "t-peer",
            shared: false,
            recordedAtMs: 1_000,
          });

          const sim = makeSim({
            serverPid: 900,
            initialTable: [
              SERVER_ROW,
              // Live peer server 100 still running with matching startTime.
              {
                pid: 100,
                ppid: 1,
                pgid: 100,
                uid: 501,
                zombie: false,
                startTime: "Sun Dec 27 23:00:00 2026",
                command: "node peer-server.mjs",
              },
              {
                pid: 200,
                ppid: 100,
                pgid: 200,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
            ],
          });
          sim.setUnavailable(true);

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: sim.host,
            options: { graceMs: 100, confirmMs: 100, pollIntervalMs: 50 },
          });

          const startup = yield* ledger.reapBeforeRecovery({ recoveringThreadIds: ["t-peer"] });
          expect(startup.isBlocked("t-peer")).toBe(true);

          // Table becomes readable again: live peer owner 100 is still alive!
          sim.setUnavailable(false);
          const clearance = yield* ledger.ensureClearedForThread({ threadId: "t-peer" });
          expect(clearance).toEqual({ cleared: true });
          expect(sim.signals).toEqual([]);
          // Peer's ledger file is preserved intact.
          expect(listEntryFiles(realStateDir)).toEqual(["200-1-peer.json"]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never sends SIGKILL to stale PIDs if post-SIGTERM table reads fail and respects wall-clock deadline",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          writeRawEntry(realStateDir, {
            version: 1,
            id: "250-1-grace-fail",
            stateDir: realStateDir,
            owner: { pid: 100, startTime: "Sun Dec 27 23:00:00 2026" },
            root: {
              pid: 250,
              startTime: START,
              pgid: 250,
              command: "claude --stdio",
              uid: 501,
            },
            ownsRootGroup: true,
            groups: [],
            descendants: [],
            threadId: "t-grace-fail",
            shared: false,
            recordedAtMs: 1_000,
          });

          let fakeNow = 10_000;
          let readCount = 0;
          const sim = makeSim({
            initialTable: [
              SERVER_ROW,
              {
                pid: 250,
                ppid: 1,
                pgid: 250,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
            ],
            nowMs: () => fakeNow,
            onReadProcesses: () => {
              readCount += 1;
              if (readCount >= 2) {
                // Simulate a slow failing read advancing past the grace budget immediately.
                fakeNow += 5_000;
              }
            },
            onSignal: (_target, signal) => {
              if (signal === "SIGTERM") {
                sim.setUnavailable(true);
              }
            },
          });

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: sim.host,
            options: { graceMs: 1_500, confirmMs: 1_500, pollIntervalMs: 100 },
          });

          const result = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["t-grace-fail"],
          });

          expect(sim.signals.map((s) => s.signal)).toEqual(["SIGTERM"]);
          // Wall-clock deadline cut polling after 1 grace read instead of 15 attempts.
          expect(readCount).toBe(2);
          expect(result.isBlocked("t-grace-fail")).toBe(true);
          expect(listEntryFiles(realStateDir)).toEqual(["250-1-grace-fail.json"]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "prunes exited descendants so long sessions past 512 tools still reap new survivors",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const sim = makeSim({
            serverPid: 900,
            initialTable: [
              SERVER_ROW,
              {
                pid: 200,
                ppid: 900,
                pgid: 200,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
            ],
            onSignal: (target, _signal, table) => {
              for (let i = table.length - 1; i >= 0; i -= 1) {
                const row = table[i]!;
                if (
                  (target.kind === "group" && row.pgid === target.pgid) ||
                  (target.kind === "process" && row.pid === target.pid)
                ) {
                  table.splice(i, 1);
                }
              }
            },
          });

          const oldLedger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: sim.host,
          });
          const handle = yield* oldLedger.track({ pid: 200, threadId: "t-long-session" });

          // Simulate 530 short-lived descendants in batches of 106 that exit between samples.
          for (let batch = 0; batch < 5; batch += 1) {
            const pids: Array<number> = [];
            const rows: Array<ObservedProcess> = [
              SERVER_ROW,
              {
                pid: 200,
                ppid: 900,
                pgid: 200,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
            ];
            for (let j = 0; j < 106; j += 1) {
              const pid = 2_000 + batch * 200 + j;
              pids.push(pid);
              rows.push({
                pid,
                ppid: 200,
                pgid: pid,
                uid: 501,
                zombie: false,
                startTime: START,
                command: `tool-${pid}`,
              });
            }
            sim.setTable(rows);
            yield* handle.updateDescendants(pids, []);
          }

          // Now descendant #531 (pid 9999) is running when the old server crashes and root exits.
          const survivorRow: ObservedProcess = {
            pid: 9999,
            ppid: 1,
            pgid: 9999,
            uid: 501,
            zombie: false,
            startTime: "Sun Dec 27 23:08:00 2026",
            command: "sleep 300",
          };
          sim.setTable([
            SERVER_ROW,
            {
              pid: 200,
              ppid: 900,
              pgid: 200,
              uid: 501,
              zombie: false,
              startTime: START,
              command: "claude --stdio",
            },
            survivorRow,
          ]);
          yield* handle.updateDescendants([9999], [9999]);

          // Old server 900 dies; new server 901 boots with only escaped descendant 9999 still alive.
          const newSim = makeSim({
            serverPid: 901,
            initialTable: [{ ...SERVER_ROW, pid: 901, pgid: 901 }, survivorRow],
            onSignal: (target, _signal, table) => {
              for (let i = table.length - 1; i >= 0; i -= 1) {
                const row = table[i]!;
                if (
                  (target.kind === "group" && row.pgid === target.pgid) ||
                  (target.kind === "process" && row.pid === target.pid)
                ) {
                  table.splice(i, 1);
                }
              }
            },
          });
          const newLedger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: newSim.host,
            options: { graceMs: 100, confirmMs: 100, pollIntervalMs: 50 },
          });
          const result = yield* newLedger.reapBeforeRecovery({
            recoveringThreadIds: ["t-long-session"],
          });
          expect(result.clearedEntries).toBe(1);
          expect(result.stoppedPids).toContain(9999);
          expect(newSim.getTable().map((r) => r.pid)).toEqual([901]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "retries initial ledger persistence on next updateDescendants when initial observe fails",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const sim = makeSim({
            initialTable: [
              SERVER_ROW,
              {
                pid: 210,
                ppid: 900,
                pgid: 210,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
            ],
          });
          sim.setUnavailable(true);
          const ledger = yield* ProviderProcessLedger.make({ stateDir, host: sim.host });

          const handle = yield* ledger.track({ pid: 210, threadId: "t-retry-init" });
          expect(listEntryFiles(stateDir)).toEqual([]);

          // Table recovers on the next sample: updateDescendants persists the entry!
          sim.setUnavailable(false);
          yield* handle.updateDescendants([], []);
          expect(listEntryFiles(stateDir)).toHaveLength(1);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves corrupt and newer-version ledger files and fails closed until removed", () =>
    Effect.gen(function* () {
      const stateDir = makeTempDir();
      try {
        const dir = NodePath.join(stateDir, "provider-processes");
        NodeFS.mkdirSync(dir, { recursive: true });
        const corruptPath = NodePath.join(dir, "corrupt.json");
        const v2Path = NodePath.join(dir, "future-v2.json");
        NodeFS.writeFileSync(corruptPath, "{not valid json", "utf8");
        NodeFS.writeFileSync(v2Path, '{"version":2,"id":"future"}', "utf8");

        const sim = makeSim({ initialTable: [SERVER_ROW] });
        const ledger = yield* ProviderProcessLedger.make({ stateDir, host: sim.host });

        const result = yield* ledger.reapBeforeRecovery({
          recoveringThreadIds: ["t-any"],
        });

        expect(result.blocked).toHaveLength(2);
        expect(result.isBlocked("t-any")).toBe(true);
        expect(NodeFS.existsSync(corruptPath)).toBe(true);
        expect(NodeFS.existsSync(v2Path)).toBe(true);

        const stillBlocked = yield* ledger.ensureClearedForThread({ threadId: "t-any" });
        expect(stillBlocked.cleared).toBe(false);

        // Once operator removes both unreadable files, clearance succeeds.
        NodeFS.rmSync(corruptPath);
        NodeFS.rmSync(v2Path);
        const cleared = yield* ledger.ensureClearedForThread({ threadId: "t-any" });
        expect(cleared).toEqual({ cleared: true });
      } finally {
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "honors PERSI_KEEP_PROCESS=1 below a matched root and avoids group-signalling kept members",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          writeRawEntry(realStateDir, {
            version: 1,
            id: "200-1-keep",
            stateDir: realStateDir,
            owner: { pid: 100, startTime: "Sun Dec 27 23:00:00 2026" },
            root: {
              pid: 200,
              startTime: START,
              pgid: 200,
              command: "claude --stdio",
              uid: 501,
            },
            ownsRootGroup: true,
            groups: [],
            descendants: [],
            threadId: "t-keep",
            shared: false,
            recordedAtMs: 1_000,
          });

          const sim = makeSim({
            initialTable: [
              SERVER_ROW,
              {
                pid: 200,
                ppid: 1,
                pgid: 200,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
              // Child in the same PGID marked PERSI_KEEP_PROCESS=1, plus its grandchild.
              {
                pid: 201,
                ppid: 200,
                pgid: 200,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "dev-server --port 3000",
              },
              {
                pid: 202,
                ppid: 201,
                pgid: 200,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "dev-worker",
              },
              // Normal non-kept child in the same PGID must still be stopped individually.
              {
                pid: 203,
                ppid: 200,
                pgid: 200,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "bash -c work",
              },
            ],
            envMap: new Map([[201, { keep: true }]]),
            onSignal: (target, _signal, table) => {
              for (let i = table.length - 1; i >= 0; i -= 1) {
                const row = table[i]!;
                if (
                  (target.kind === "group" && row.pgid === target.pgid) ||
                  (target.kind === "process" && row.pid === target.pid)
                ) {
                  table.splice(i, 1);
                }
              }
            },
          });

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: sim.host,
            options: { graceMs: 100, confirmMs: 100, pollIntervalMs: 50 },
          });
          const result = yield* ledger.reapBeforeRecovery({ recoveringThreadIds: ["t-keep"] });

          expect(result.clearedEntries).toBe(1);
          expect(sim.signals.some((s) => s.target.kind === "group")).toBe(false);
          expect([...result.stoppedPids].sort((a, b) => a - b)).toEqual([200, 203]);
          expect(sim.getTable().map((r) => r.pid)).toEqual([900, 201, 202]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists blocked env-scan orphans to disk so the block survives a subsequent restart",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const orphanRow: ObservedProcess = {
            pid: 555,
            ppid: 1,
            pgid: 555,
            uid: 501,
            zombie: false,
            startTime: START,
            command: "claude --stdio",
          };
          const sim = makeSim({
            initialTable: [SERVER_ROW, orphanRow],
            envMap: new Map([[555, { ownerId: "owner-fc", threadId: "t-env-persist" }]]),
            // Stubborn process ignores all signals.
          });

          const firstServer = yield* ProviderProcessLedger.make({
            stateDir,
            host: sim.host,
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });
          const firstResult = yield* firstServer.reapBeforeRecovery({
            recoveringThreadIds: ["t-env-persist"],
          });
          expect(firstResult.isBlocked("t-env-persist")).toBe(true);
          expect(listEntryFiles(stateDir)).toHaveLength(1);

          // Second restart has empty recoveringThreadIds, yet still blocks because entry was persisted!
          const secondServer = yield* ProviderProcessLedger.make({
            stateDir,
            host: { ...sim.host, serverPid: 901 },
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });
          sim.setTable([{ ...SERVER_ROW, pid: 901, pgid: 901 }, orphanRow]);
          const secondResult = yield* secondServer.reapBeforeRecovery({
            recoveringThreadIds: [],
          });
          expect(secondResult.isBlocked("t-env-persist")).toBe(true);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes updateDescendants and forgetIfStopped so a slow update never recreates a deleted file",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const childObserveStarted = yield* Deferred.make<void>();
          const releaseChildObserve = yield* Deferred.make<void>();
          const sim = makeSim({
            initialTable: [
              SERVER_ROW,
              {
                pid: 200,
                ppid: 900,
                pgid: 200,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
              {
                pid: 201,
                ppid: 200,
                pgid: 201,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "tool",
              },
            ],
          });

          const hostWithSlowObserve: ProviderProcessLedgerHost = {
            ...sim.host,
            observePid: (pid) => {
              if (pid === 201) {
                return Deferred.succeed(childObserveStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseChildObserve)),
                  Effect.andThen(sim.host.observePid!(pid)),
                );
              }
              return sim.host.observePid!(pid);
            },
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir,
            host: hostWithSlowObserve,
          });
          const handle = yield* ledger.track({ pid: 200, threadId: "t-race" });

          const updateFiber = yield* handle.updateDescendants([201], [201]).pipe(Effect.forkChild);
          yield* Deferred.await(childObserveStarted);

          // Processes exited; close starts while updateDescendants is mid-flight.
          sim.setTable([SERVER_ROW]);
          const closeFiber = yield* handle.forgetIfStopped.pipe(Effect.forkChild);
          yield* Deferred.succeed(releaseChildObserve, undefined);
          yield* Fiber.join(updateFiber);
          yield* Fiber.join(closeFiber);

          // File must stay removed (not recreated by the overlapping update).
          expect(listEntryFiles(stateDir)).toEqual([]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Windows refreshDescendants records tool descendants and reaps them even after the root exits",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const ownerStart = "134000000000000000";
          const rootStart = "134000000010000000";
          const childStart = "134000000020000000";
          const winSim = makeSim({
            platform: "win32",
            serverPid: 1000,
            initialTable: [
              {
                pid: 1000,
                ppid: 4,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ownerStart,
                command: "node.exe server.mjs",
              },
              {
                pid: 4000,
                ppid: 1000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: rootStart,
                command: "cmd.exe /c claude",
              },
            ],
            onWindowsKill: (targets, table) => {
              const killed = new Set(targets.map((t) => `${t.pid}:${t.startTime}`));
              for (let i = table.length - 1; i >= 0; i -= 1) {
                const row = table[i]!;
                if (killed.has(`${row.pid}:${row.startTime}`)) table.splice(i, 1);
              }
            },
          });

          const oldLedger = yield* ProviderProcessLedger.make({
            stateDir,
            host: winSim.host,
          });
          const handle = yield* oldLedger.track({ pid: 4000, threadId: "t-win-desc" });

          // Tool child spawns under Windows root; refreshDescendants records it on disk.
          winSim.setTable([
            ...winSim.getTable(),
            {
              pid: 4001,
              ppid: 4000,
              pgid: null,
              uid: null,
              zombie: false,
              startTime: childStart,
              command: "python.exe long-tool.py",
            },
          ]);
          yield* handle.refreshDescendants();

          // Old server 1000 crashes AND root 4000 exits on closed stdio, leaving tool 4001 alive.
          winSim.setTable([
            {
              pid: 2000,
              ppid: 4,
              pgid: null,
              uid: null,
              zombie: false,
              startTime: "134000000090000000",
              command: "node.exe server.mjs",
            },
            {
              pid: 4001,
              ppid: 4000,
              pgid: null,
              uid: null,
              zombie: false,
              startTime: childStart,
              command: "python.exe long-tool.py",
            },
          ]);
          const newLedger = yield* ProviderProcessLedger.make({
            stateDir,
            host: { ...winSim.host, serverPid: 2000 },
            options: { graceMs: 100, confirmMs: 100, pollIntervalMs: 50 },
          });
          const result = yield* newLedger.reapBeforeRecovery({
            recoveringThreadIds: ["t-win-desc"],
          });

          expect(result.clearedEntries).toBe(1);
          expect(result.blocked).toEqual([]);
          expect(result.stoppedPids).toEqual([4001]);
          expect(winSim.winKills[0]).toEqual([{ pid: 4001, startTime: childStart }]);
          expect(winSim.getTable().map((row) => row.pid)).toEqual([2000]);
          expect(listEntryFiles(stateDir)).toEqual([]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
  it.effect(
    "persists walked unrecorded child survivors into descendants when blocking so subsequent checks and restarts still stop them",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          writeRawEntry(realStateDir, {
            version: 1,
            id: "200-1-walked-survivor",
            stateDir: realStateDir,
            owner: { pid: 100, startTime: "Sun Dec 27 23:00:00 2026" },
            root: {
              pid: 200,
              startTime: START,
              pgid: 200,
              command: "claude --stdio",
              uid: 501,
            },
            ownsRootGroup: true,
            groups: [],
            descendants: [],
            threadId: "t-walked-survivor",
            shared: false,
            recordedAtMs: 1_000,
          });

          const childRow: ObservedProcess = {
            pid: 201,
            ppid: 200,
            pgid: 201,
            uid: 501,
            zombie: false,
            startTime: "Sun Dec 27 23:06:00 2026",
            command: "python3 stubborn-child.py",
          };
          let stubborn = true;
          const sim = makeSim({
            initialTable: [
              SERVER_ROW,
              {
                pid: 200,
                ppid: 1,
                pgid: 200,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
              childRow,
            ],
            onSignal: (target, _signal, table) => {
              for (let i = table.length - 1; i >= 0; i -= 1) {
                const row = table[i]!;
                if (row.pid === 201 && stubborn) continue;
                if (
                  (target.kind === "group" && row.pgid === target.pgid) ||
                  (target.kind === "process" && row.pid === target.pid)
                ) {
                  table.splice(i, 1);
                }
              }
            },
          });

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: sim.host,
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });
          const startup = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["t-walked-survivor"],
          });
          expect(startup.isBlocked("t-walked-survivor")).toBe(true);
          // Root 200 exited, child 201 survived and was persisted into descendants on disk.
          expect(sim.getTable().map((r) => r.pid)).toEqual([900, 201]);

          // Still stubborn on ensureClearedForThread -> stays blocked (never forgets child 201!).
          const stillBlocked = yield* ledger.ensureClearedForThread({
            threadId: "t-walked-survivor",
          });
          expect(stillBlocked.cleared).toBe(false);

          // Even after a restart (fresh ledger reading disk), child 201 is found and stopped!
          stubborn = false;
          const restartedLedger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: { ...sim.host, serverPid: 901 },
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });
          sim.setTable([{ ...SERVER_ROW, pid: 901, pgid: 901 }, childRow]);
          const restartResult = yield* restartedLedger.reapBeforeRecovery({
            recoveringThreadIds: ["t-walked-survivor"],
          });
          expect(restartResult.clearedEntries).toBe(1);
          expect(restartResult.stoppedPids).toContain(201);
          expect(sim.getTable().map((r) => r.pid)).toEqual([901]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "ignores PERSI_KEEP_PROCESS=1 on the recorded provider root so a live root is never judged gone",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          writeRawEntry(realStateDir, {
            version: 1,
            id: "220-1-keep-root",
            stateDir: realStateDir,
            owner: { pid: 100, startTime: "Sun Dec 27 23:00:00 2026" },
            root: {
              pid: 220,
              startTime: START,
              pgid: 220,
              command: "claude --stdio",
              uid: 501,
            },
            ownsRootGroup: true,
            groups: [],
            descendants: [],
            threadId: "t-keep-root",
            shared: false,
            recordedAtMs: 1_000,
          });

          const sim = makeSim({
            initialTable: [
              SERVER_ROW,
              {
                pid: 220,
                ppid: 1,
                pgid: 220,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
            ],
            envMap: new Map([[220, { keep: true, ownerId: "owner-fc", threadId: "t-keep-root" }]]),
            onSignal: (target, _signal, table) => {
              for (let i = table.length - 1; i >= 0; i -= 1) {
                const row = table[i]!;
                if (
                  (target.kind === "group" && row.pgid === target.pgid) ||
                  (target.kind === "process" && row.pid === target.pid)
                ) {
                  table.splice(i, 1);
                }
              }
            },
          });

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: sim.host,
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });
          const result = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["t-keep-root"],
          });
          expect(result.clearedEntries).toBe(1);
          expect(result.stoppedPids).toContain(220);
          expect(sim.getTable().map((r) => r.pid)).toEqual([900]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips a second Persi server launched from an agent shell and its foreign-owner agents during env scan and child walks",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const sim = makeSim({
            ownerId: "owner-A",
            initialTable: [
              SERVER_ROW,
              // Second Persi server started from an agent's shell still has owner-A in ps -E launch env.
              {
                pid: 300,
                ppid: 1,
                pgid: 300,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "node second-persi-server.mjs",
              },
              // Second server's own agent carries owner-B.
              {
                pid: 301,
                ppid: 300,
                pgid: 301,
                uid: 501,
                zombie: false,
                startTime: "Sun Dec 27 23:06:00 2026",
                command: "claude --stdio",
              },
              // Actual orphan of owner-A must still be stopped.
              {
                pid: 302,
                ppid: 1,
                pgid: 302,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
            ],
            envMap: new Map([
              [300, { ownerId: "owner-A", threadId: "t-agent" }],
              [301, { ownerId: "owner-B", threadId: "t-other" }],
              [302, { ownerId: "owner-A", threadId: "t-agent" }],
            ]),
            onSignal: (target, _signal, table) => {
              for (let i = table.length - 1; i >= 0; i -= 1) {
                const row = table[i]!;
                if (
                  (target.kind === "group" && row.pgid === target.pgid) ||
                  (target.kind === "process" && row.pid === target.pid)
                ) {
                  table.splice(i, 1);
                }
              }
            },
          });

          const ledger = yield* ProviderProcessLedger.make({
            stateDir,
            host: sim.host,
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });
          const result = yield* ledger.reapBeforeRecovery({ recoveringThreadIds: ["t-agent"] });
          expect(result.stoppedPids).toEqual([302]);
          expect(sim.getTable().map((r) => r.pid)).toEqual([900, 300, 301]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Windows refreshDescendants excludes installed GUI apps while still recording Program Files CLI runtimes",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const ownerStart = "134000000000000000";
          const rootStart = "134000000010000000";
          const childStart = "134000000020000000";
          const winSim = makeSim({
            platform: "win32",
            serverPid: 1000,
            initialTable: [
              {
                pid: 1000,
                ppid: 4,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ownerStart,
                command: "node.exe server.mjs",
              },
              {
                pid: 4100,
                ppid: 1000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: rootStart,
                command: "cmd.exe /c claude",
              },
              {
                pid: 4101,
                ppid: 4100,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: childStart,
                command:
                  '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --new-window',
              },
              {
                pid: 4102,
                ppid: 4100,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: childStart,
                command: '"C:\\Program Files\\nodejs\\node.exe" worker.js',
              },
            ],
          });

          const ledger = yield* ProviderProcessLedger.make({ stateDir, host: winSim.host });
          const handle = yield* ledger.track({ pid: 4100, threadId: "t-win-apps" });
          yield* handle.refreshDescendants(winSim.getTable());

          const files = listEntryFiles(stateDir);
          expect(files).toHaveLength(1);
          const stored = readEntryFile(stateDir, files[0]!);
          expect(stored.descendants.map((d) => d.pid)).toEqual([4102]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "quarantines corrupt ledger files once no owner-tagged process runs, preserves version-2 files, and recovers unreadable folders",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const dir = NodePath.join(stateDir, "provider-processes");
          NodeFS.mkdirSync(dir, { recursive: true });
          const corruptPath = NodePath.join(dir, "corrupt.json");
          NodeFS.writeFileSync(corruptPath, "{broken", "utf8");

          let envMap = new Map<number, ProcessEnvTags>([
            [500, { ownerId: "owner-fc", threadId: "t-corrupt" }],
          ]);
          const sim = makeSim({
            initialTable: [
              SERVER_ROW,
              {
                pid: 500,
                ppid: 1,
                pgid: 500,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
            ],
          });
          const hostWithDynamicEnv: ProviderProcessLedgerHost = {
            ...sim.host,
            readProcessEnvironment: () => Effect.sync(() => envMap),
          };
          const ledger = yield* ProviderProcessLedger.make({
            stateDir,
            host: hostWithDynamicEnv,
          });
          const startup = yield* ledger.reapBeforeRecovery({ recoveringThreadIds: ["t-corrupt"] });
          expect(startup.isBlocked("t-corrupt")).toBe(true);
          expect(startup.blocked[0]?.reason).toContain(corruptPath);

          // While an owner-tagged process is still running, corrupt file stays blocked (and env scan did not kill it).
          expect(sim.signals).toEqual([]);
          const blockedCheck = yield* ledger.ensureClearedForThread({ threadId: "t-corrupt" });
          expect(blockedCheck.cleared).toBe(false);
          expect(NodeFS.existsSync(corruptPath)).toBe(true);

          // Once no owner-tagged process runs, ensureClearedForThread quarantines the corrupt file and clears.
          sim.setTable([SERVER_ROW]);
          envMap = new Map();
          const clearedCheck = yield* ledger.ensureClearedForThread({ threadId: "t-corrupt" });
          expect(clearedCheck).toEqual({ cleared: true });
          expect(NodeFS.existsSync(corruptPath)).toBe(false);
          expect(NodeFS.existsSync(`${corruptPath}.corrupt`)).toBe(true);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "blocks a live unobserved pid at close and clears once that pid exits or is reused with a new startTime",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const sim = makeSim({
            initialTable: [
              SERVER_ROW,
              {
                pid: 260,
                ppid: 900,
                pgid: 260,
                uid: 501,
                zombie: false,
                startTime: START,
                command: "claude --stdio",
              },
            ],
          });
          sim.setUnavailable(true);
          const ledger = yield* ProviderProcessLedger.make({ stateDir, host: sim.host });
          const handle = yield* ledger.track({ pid: 260, threadId: "t-unobs-live" });

          // Table becomes readable at close, and unobserved pid 260 is still running!
          sim.setUnavailable(false);
          yield* handle.forgetIfStopped;
          expect(ledger.isThreadBlocked("t-unobs-live")).toBe(true);
          expect((yield* ledger.ensureClearedForThread({ threadId: "t-unobs-live" })).cleared).toBe(
            false,
          );

          // PID 260 is reused by an unrelated process with a different startTime -> clears cleanly!
          sim.setTable([
            SERVER_ROW,
            {
              pid: 260,
              ppid: 1,
              pgid: 260,
              uid: 501,
              zombie: false,
              startTime: "Sun Dec 27 23:20:00 2026",
              command: "unrelated-tool",
            },
          ]);
          expect(yield* ledger.ensureClearedForThread({ threadId: "t-unobs-live" })).toEqual({
            cleared: true,
          });
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
