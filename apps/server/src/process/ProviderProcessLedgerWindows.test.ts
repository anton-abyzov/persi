// @effect-diagnostics nodeBuiltinImport:off - filesystem fixtures for Windows process ledger regression tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { NodeServices } from "@effect/platform-node";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect, it } from "@effect/vitest";

import * as ProviderProcessLedger from "./ProviderProcessLedger.ts";
import {
  blockedMatchesThread,
  makeDefaultHostWithOptions,
  windowsPowerShellArgs,
  type ObservedProcess,
  type ProviderProcessEntry,
  type ProviderProcessLedgerHost,
} from "./providerProcessIdentity.ts";

const makeTempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-ledger-win-"));

const writeRawEntry = (stateDir: string, entry: ProviderProcessEntry) => {
  const dir = NodePath.join(stateDir, "provider-processes");
  NodeFS.mkdirSync(dir, { recursive: true });
  const filePath = NodePath.join(dir, `${entry.id}.json`);
  NodeFS.writeFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
  return filePath;
};

const listEntryFiles = (stateDir: string): string[] => {
  const dir = NodePath.join(stateDir, "provider-processes");
  if (!NodeFS.existsSync(dir)) return [];
  return NodeFS.readdirSync(dir).filter((name) => name.endsWith(".json"));
};

const OWNER_START = "134000000000000000";
const SERVER_START = "134000000090000000";
const ROOT_START = "134000000010000000";

const WIN_SERVER_ROW: ObservedProcess = {
  pid: 5004,
  ppid: 4,
  pgid: null,
  uid: null,
  zombie: false,
  startTime: SERVER_START,
  command: '"C:\\Program Files\\Persi\\SpecWithCode.exe" bin.mjs serve',
};

const makeWinSim = (input: {
  readonly serverPid?: number;
  readonly initialTable: ReadonlyArray<ObservedProcess>;
  readonly unavailable?: boolean;
  readonly onWindowsKill?: (
    targets: ReadonlyArray<{ readonly pid: number; readonly startTime: string }>,
    table: Array<ObservedProcess>,
  ) => void;
  readonly onReadProcesses?: () => void;
}) => {
  let table: Array<ObservedProcess> = [...input.initialTable];
  let unavailable = input.unavailable ?? false;
  let readCount = 0;
  const winKills: Array<ReadonlyArray<{ readonly pid: number; readonly startTime: string }>> = [];
  const serverPid = input.serverPid ?? 5004;

  const host: ProviderProcessLedgerHost = {
    platform: "win32",
    serverPid,
    uid: null,
    ownerId: "owner-win",
    readProcesses: Effect.sync(() => {
      readCount += 1;
      input.onReadProcesses?.();
      return unavailable ? undefined : [...table];
    }),
    observePid: (pid) =>
      Effect.sync(() => (unavailable ? undefined : table.find((row) => row.pid === pid))),
    signalPosix: () => {},
    killWindowsVerified: (targets) =>
      Effect.sync(() => {
        winKills.push(targets);
        input.onWindowsKill?.(targets, table);
      }),
    sleep: () => Effect.void,
  };

  return {
    host,
    winKills,
    getReadCount: () => readCount,
    getTable: () => table,
    setTable: (next: ReadonlyArray<ObservedProcess>) => {
      table = [...next];
    },
    setUnavailable: (next: boolean) => {
      unavailable = next;
    },
  };
};

describe("ProviderProcessLedger Windows unreadable & timed-out regressions", () => {
  it("never lets an unowned non-shared probe block unrelated threads", () => {
    expect(
      blockedMatchesThread(
        {
          entryId: "unobserved-8852-5004-1",
          rootPid: 8852,
          survivingPids: [8852],
          shared: false,
          reason: "probe",
        },
        "thread-e2e",
        "e2e-fake",
      ),
    ).toBe(false);

    expect(
      blockedMatchesThread(
        {
          entryId: "shared-block",
          rootPid: 0,
          survivingPids: [],
          shared: true,
          reason: "corrupt ledger",
        },
        "thread-e2e",
        "e2e-fake",
      ),
    ).toBe(true);
  });

  it("encodes Windows PowerShell scripts with -NoLogo, -ExecutionPolicy Bypass, -InputFormat None, and UTF-16LE -EncodedCommand", () => {
    const script = "SELECT ProcessId FROM Win32_Process WHERE ProcessId=5004";
    const args = windowsPowerShellArgs(script);
    expect(args.slice(0, 10)).toEqual([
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
    ]);
    const decoded = Buffer.from(args[10]!, "base64").toString("utf16le");
    expect(decoded).toBe(script);
  });

  it.effect(
    "allows Windows session open during unreadable reads while keeping deferrals to reap once readable",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const sim = makeWinSim({
            initialTable: [
              WIN_SERVER_ROW,
              {
                pid: 8852,
                ppid: 5004,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ROOT_START,
                command: "SpecWithCode.exe fake-acp-agent.mjs",
              },
              {
                pid: 4100,
                ppid: 5004,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ROOT_START,
                command: '"C:\\Program Files\\nodejs\\node.exe" agent.js',
              },
            ],
            unavailable: true,
            onWindowsKill: (targets, table) => {
              const killed = new Set(targets.map((t) => `${t.pid}:${t.startTime}`));
              for (let i = table.length - 1; i >= 0; i -= 1) {
                const row = table[i]!;
                if (killed.has(`${row.pid}:${row.startTime}`)) table.splice(i, 1);
              }
            },
          });

          const ledger = yield* ProviderProcessLedger.make({
            stateDir,
            host: sim.host,
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });

          // 1. Unowned probe (no threadId, shared: false) opens and closes while table is unreadable.
          const probe = yield* ledger.track({ pid: 8852 });
          yield* probe.forgetIfStopped;
          expect(ledger.isThreadBlocked("t-e2e", "e2e-fake")).toBe(false);
          const readsBeforeOpen = sim.getReadCount();
          expect(
            yield* ledger.ensureClearedForThread({
              threadId: "t-e2e",
              providerInstanceId: "e2e-fake",
            }),
          ).toEqual({ cleared: true });
          // No stale block was registered for the unreadable ownerless probe, so session open needs zero reads.
          expect(sim.getReadCount()).toBe(readsBeforeOpen);

          // 2. Tracked thread closes while table is unreadable, opens while STILL unreadable,
          //    and STILL retains its deferral so the next readable open reaps process 4100.
          sim.setUnavailable(false);
          const tracked = yield* ledger.track({
            pid: 4100,
            threadId: "t-win-unreadable",
            providerInstanceId: "e2e-fake",
          });
          expect(listEntryFiles(stateDir)).toHaveLength(1);

          sim.setUnavailable(true);
          yield* tracked.forgetIfStopped;
          expect(ledger.isThreadBlocked("t-win-unreadable", "e2e-fake")).toBe(false);
          expect(
            yield* ledger.ensureClearedForThread({
              threadId: "t-win-unreadable",
              providerInstanceId: "e2e-fake",
            }),
          ).toEqual({ cleared: true });
          expect(sim.winKills).toHaveLength(0);

          // Table becomes readable on a later open: deferral was kept and now reaps 4100.
          sim.setUnavailable(false);
          const clearedAfterRecovery = yield* ledger.ensureClearedForThread({
            threadId: "t-win-unreadable",
            providerInstanceId: "e2e-fake",
          });
          expect(clearedAfterRecovery).toEqual({ cleared: true });
          expect(sim.winKills).toEqual([[{ pid: 4100, startTime: ROOT_START }]]);
          expect(sim.getTable().map((r) => r.pid)).toEqual([5004, 8852]);
          expect(listEntryFiles(stateDir)).toHaveLength(0);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "defers owned processes unobserved from spawn through close on Windows and enforces once readable",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const sim = makeWinSim({
            initialTable: [
              WIN_SERVER_ROW,
              {
                pid: 4300,
                ppid: 5004,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ROOT_START,
                command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
              },
            ],
            unavailable: true,
          });
          const ledger = yield* ProviderProcessLedger.make({
            stateDir,
            host: sim.host,
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });

          // Both track() and forgetIfStopped fail to read the table for a thread-owned process.
          const handle = yield* ledger.track({
            pid: 4300,
            threadId: "t-win-unobserved",
            providerInstanceId: "claude-win",
          });
          yield* handle.forgetIfStopped;
          expect(ledger.isThreadBlocked("t-win-unobserved", "claude-win")).toBe(false);
          expect(
            yield* ledger.ensureClearedForThread({
              threadId: "t-win-unobserved",
              providerInstanceId: "claude-win",
            }),
          ).toEqual({ cleared: true });

          // Once the table becomes readable while 4300 is still alive, open blocks and confirms it.
          sim.setUnavailable(false);
          const blocked = yield* ledger.ensureClearedForThread({
            threadId: "t-win-unobserved",
            providerInstanceId: "claude-win",
          });
          expect(blocked.cleared).toBe(false);
          expect(ledger.isThreadBlocked("t-win-unobserved", "claude-win")).toBe(true);

          // Confirmed live unobserved PID stays blocked even if the table blips unreadable again.
          sim.setUnavailable(true);
          const stillBlocked = yield* ledger.ensureClearedForThread({
            threadId: "t-win-unobserved",
            providerInstanceId: "claude-win",
          });
          expect(stillBlocked.cleared).toBe(false);

          // Once 4300 actually exits and the table is readable, the thread clears.
          sim.setTable([WIN_SERVER_ROW]);
          sim.setUnavailable(false);
          expect(
            yield* ledger.ensureClearedForThread({
              threadId: "t-win-unobserved",
              providerInstanceId: "claude-win",
            }),
          ).toEqual({ cleared: true });
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "retires lingering ownerless processes on readable opens without blocking unrelated threads",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          let killSucceeds = false;
          const sim = makeWinSim({
            initialTable: [
              WIN_SERVER_ROW,
              {
                pid: 8899,
                ppid: 5004,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ROOT_START,
                command: "SpecWithCode.exe probe.mjs",
              },
            ],
            onWindowsKill: (targets, table) => {
              if (!killSucceeds) return;
              const killed = new Set(targets.map((t) => `${t.pid}:${t.startTime}`));
              for (let i = table.length - 1; i >= 0; i -= 1) {
                const row = table[i]!;
                if (killed.has(`${row.pid}:${row.startTime}`)) table.splice(i, 1);
              }
            },
          });
          const ledger = yield* ProviderProcessLedger.make({
            stateDir,
            host: sim.host,
            options: { graceMs: 40, confirmMs: 40, pollIntervalMs: 20 },
          });

          const probe = yield* ledger.track({ pid: 8899 });
          expect(listEntryFiles(stateDir)).toHaveLength(1);
          yield* probe.forgetIfStopped;
          // Probe survived first close, but must never block an unrelated thread.
          expect(ledger.isThreadBlocked("t-other", "e2e-fake")).toBe(false);
          expect(listEntryFiles(stateDir)).toHaveLength(1);

          // Next readable open for an unrelated thread retries and cleans up the lingering ownerless probe.
          killSucceeds = true;
          expect(
            yield* ledger.ensureClearedForThread({
              threadId: "t-other",
              providerInstanceId: "e2e-fake",
            }),
          ).toEqual({ cleared: true });
          expect(sim.getTable().map((r) => r.pid)).toEqual([5004]);
          expect(listEntryFiles(stateDir)).toHaveLength(0);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not block Windows recovery when unreadable, but keeps confirmed survivors blocked across post-kill read failures",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const entry: ProviderProcessEntry = {
            version: 1,
            id: "4200-1-win-crash",
            stateDir: realStateDir,
            owner: { pid: 1000, startTime: OWNER_START },
            root: {
              pid: 4200,
              startTime: ROOT_START,
              pgid: null,
              command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
            },
            ownsRootGroup: false,
            groups: [],
            descendants: [],
            threadId: "t-win-crash",
            shared: false,
            providerInstanceId: "claude-win",
            recordedAtMs: 1_000,
          };
          writeRawEntry(realStateDir, entry);

          // Case A: Table unreadable at startup AND at session open -> session still opens, file kept.
          const simUnreadable = makeWinSim({
            initialTable: [WIN_SERVER_ROW],
            unavailable: true,
          });
          const ledgerA = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: simUnreadable.host,
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });
          const startupA = yield* ledgerA.reapBeforeRecovery({
            recoveringThreadIds: ["t-win-crash"],
          });
          expect(startupA.isBlocked("t-win-crash")).toBe(false);
          expect(ledgerA.isThreadBlocked("t-win-crash")).toBe(false);
          expect(
            yield* ledgerA.ensureClearedForThread({
              threadId: "t-win-crash",
              providerInstanceId: "claude-win",
            }),
          ).toEqual({ cleared: true });
          expect(listEntryFiles(realStateDir)).toEqual(["4200-1-win-crash.json"]);

          // Case B: Confirmed live survivor must STAY blocked when a retry gets a readable initial read
          //         followed by an unreadable post-kill read (regression for confirmed survivor downgrade).
          let failAfterInitialRetryRead = false;
          let retryReads = 0;
          const simStubborn = makeWinSim({
            initialTable: [
              WIN_SERVER_ROW,
              {
                pid: 4200,
                ppid: 1000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ROOT_START,
                command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
              },
            ],
            unavailable: true,
            onReadProcesses: () => {
              if (!failAfterInitialRetryRead) return;
              retryReads += 1;
              if (retryReads >= 2) simStubborn.setUnavailable(true);
            },
          });
          const ledgerB = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: simStubborn.host,
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });
          const startupB = yield* ledgerB.reapBeforeRecovery({
            recoveringThreadIds: ["t-win-crash"],
          });
          expect(startupB.isBlocked("t-win-crash")).toBe(false);

          // Table becomes readable: 4200 survives kill -> confirmed live survivor blocks open.
          simStubborn.setUnavailable(false);
          const blockedResult = yield* ledgerB.ensureClearedForThread({
            threadId: "t-win-crash",
            providerInstanceId: "claude-win",
          });
          expect(blockedResult.cleared).toBe(false);
          if (!blockedResult.cleared) {
            expect(blockedResult.survivingPids).toEqual([4200]);
          }
          expect(ledgerB.isThreadBlocked("t-win-crash")).toBe(true);

          // Retry with readable initial read, kill runs, then post-kill poll fails -> MUST stay blocked!
          failAfterInitialRetryRead = true;
          const retryBlocked = yield* ledgerB.ensureClearedForThread({
            threadId: "t-win-crash",
            providerInstanceId: "claude-win",
          });
          expect(retryBlocked.cleared).toBe(false);
          expect(ledgerB.isThreadBlocked("t-win-crash")).toBe(true);

          // Case B2: First reap sees 4200 alive after first stop (afterGrace), then fails read after escalation -> BLOCKS!
          let readsB2 = 0;
          const simEscalationFail = makeWinSim({
            initialTable: [
              WIN_SERVER_ROW,
              {
                pid: 4200,
                ppid: 1000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ROOT_START,
                command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
              },
            ],
            onReadProcesses: () => {
              readsB2 += 1;
              // Read 1 = initialTable, Read 2 = poll after first kill (sees 4200 alive!), Read 3+ = unreadable.
              if (readsB2 >= 3) simEscalationFail.setUnavailable(true);
            },
          });
          const ledgerB2 = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: simEscalationFail.host,
            options: { graceMs: 25, confirmMs: 25, pollIntervalMs: 25 },
          });
          const startupB2 = yield* ledgerB2.reapBeforeRecovery({
            recoveringThreadIds: ["t-win-crash"],
          });
          expect(startupB2.isBlocked("t-win-crash")).toBe(true);
          expect(ledgerB2.isThreadBlocked("t-win-crash")).toBe(true);

          // Case C: Readable at startup, first kill runs, EVERY post-kill poll times out -> defers instead of deadlocking.
          let readsC = 0;
          const simPostKillTimeout = makeWinSim({
            initialTable: [
              WIN_SERVER_ROW,
              {
                pid: 4200,
                ppid: 1000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ROOT_START,
                command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
              },
            ],
            onReadProcesses: () => {
              readsC += 1;
              if (readsC >= 2) simPostKillTimeout.setUnavailable(true);
            },
          });
          const ledgerC = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: simPostKillTimeout.host,
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });
          const startupC = yield* ledgerC.reapBeforeRecovery({
            recoveringThreadIds: ["t-win-crash"],
          });
          expect(startupC.stoppedPids).toContain(4200);
          expect(startupC.isBlocked("t-win-crash")).toBe(false);
          expect(
            yield* ledgerC.ensureClearedForThread({
              threadId: "t-win-crash",
              providerInstanceId: "claude-win",
            }),
          ).toEqual({ cleared: true });
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "handles timed-out Windows PowerShell reads and batches large killWindowsVerified calls in makeDefaultHost",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const observedArgs: Array<ReadonlyArray<string>> = [];
          let mode: "timeout" | "readable" | "exited" = "timeout";

          const winJsonAlive = JSON.stringify([
            {
              ProcessId: 5004,
              ParentProcessId: 4,
              Start: SERVER_START,
              CommandLine: "SpecWithCode.exe bin.mjs serve",
            },
            {
              ProcessId: 6100,
              ParentProcessId: 5004,
              Start: ROOT_START,
              CommandLine: "SpecWithCode.exe fake-acp-agent.mjs",
            },
          ]);
          const winJsonExited = JSON.stringify([
            {
              ProcessId: 5004,
              ParentProcessId: 4,
              Start: SERVER_START,
              CommandLine: "SpecWithCode.exe bin.mjs serve",
            },
          ]);

          const fakeSpawner = ChildProcessSpawner.ChildProcessSpawner.of({
            spawn: () => Effect.die("unused"),
            exitCode: () => Effect.die("unused"),
            streamString: () => Effect.die("unused") as never,
            streamLines: () => Effect.die("unused") as never,
            lines: () => Effect.die("unused"),
            string: (command) => {
              if (ChildProcess.isStandardCommand(command)) {
                observedArgs.push(command.args);
              }
              if (mode === "timeout") {
                return Effect.never;
              }
              return Effect.succeed(mode === "readable" ? winJsonAlive : winJsonExited);
            },
          });

          const host = yield* makeDefaultHostWithOptions({
            processReadTimeout: "40 millis",
            serverPid: 5004,
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                Layer.succeed(HostProcessPlatform, "win32"),
                Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner),
              ),
            ),
          );

          const ledger = yield* ProviderProcessLedger.make({
            stateDir,
            host,
            options: { graceMs: 40, confirmMs: 40, pollIntervalMs: 20 },
          });

          // While PowerShell hangs and hits processReadTimeout, track + close + ensureClearedForThread
          // complete cleanly without blocking session opens.
          const timedOutHandle = yield* ledger.track({
            pid: 6100,
            threadId: "t-win-timeout",
            providerInstanceId: "e2e-fake",
          });
          yield* timedOutHandle.forgetIfStopped;
          expect(ledger.isThreadBlocked("t-win-timeout", "e2e-fake")).toBe(false);
          expect(
            yield* ledger.ensureClearedForThread({
              threadId: "t-win-timeout",
              providerInstanceId: "e2e-fake",
            }),
          ).toEqual({ cleared: true });

          // Once PowerShell responds normally, the deferred unobserved PID is checked:
          // blocked while 6100 is still alive, then cleared once 6100 exits.
          mode = "readable";
          const blockedWhenReadable = yield* ledger.ensureClearedForThread({
            threadId: "t-win-timeout",
            providerInstanceId: "e2e-fake",
          });
          expect(blockedWhenReadable.cleared).toBe(false);

          mode = "exited";
          expect(
            yield* ledger.ensureClearedForThread({
              threadId: "t-win-timeout",
              providerInstanceId: "e2e-fake",
            }),
          ).toEqual({ cleared: true });

          // killWindowsVerified uses -InputFormat None -EncodedCommand and splits >200 targets into safe batches.
          const argsBeforeKill = observedArgs.length;
          const largeBatch = Array.from({ length: 250 }, (_, index) => ({
            pid: 10_000 + index,
            startTime: ROOT_START,
          }));
          yield* host.killWindowsVerified(largeBatch);
          const killCalls = observedArgs.slice(argsBeforeKill);
          expect(killCalls).toHaveLength(2);
          const seenKillPairs: Array<string> = [];
          for (const args of killCalls) {
            expect(args).toContain("-NoLogo");
            expect(args).toContain("-ExecutionPolicy");
            expect(args).toContain("Bypass");
            expect(args).toContain("-InputFormat");
            expect(args).toContain("None");
            expect(args).toContain("-EncodedCommand");
            const decoded = Buffer.from(
              args[args.indexOf("-EncodedCommand") + 1]!,
              "base64",
            ).toString("utf16le");
            expect(decoded).toContain("$PSModuleAutoLoadingPreference='None'");
            expect(decoded).toContain("[System.Diagnostics.Process]::GetProcessById");
            expect(decoded).toContain("$p.Kill()");
            expect(decoded).not.toContain("Import-Module");
            const pairs = [...decoded.matchAll(/'(\d+:\d+)'/g)].map((m) => m[1]!);
            seenKillPairs.push(...pairs);
            // Well under Windows's 32,767-char CreateProcess command-line limit.
            expect(args.join(" ").length).toBeLessThan(20_000);
          }
          expect(seenKillPairs).toEqual(largeBatch.map((t) => `${t.pid}:${t.startTime}`));

          // Every Windows PowerShell query uses pure .NET WMI + StringBuilder with zero Import-Module calls.
          const queryCalls = observedArgs.slice(0, argsBeforeKill);
          expect(queryCalls.length).toBeGreaterThanOrEqual(3);
          for (const args of queryCalls) {
            expect(args).toContain("-NoLogo");
            expect(args).toContain("-ExecutionPolicy");
            expect(args).toContain("Bypass");
            expect(args).toContain("-InputFormat");
            expect(args).toContain("None");
            expect(args).toContain("-EncodedCommand");
            const decoded = Buffer.from(
              args[args.indexOf("-EncodedCommand") + 1]!,
              "base64",
            ).toString("utf16le");
            expect(decoded).toContain("$PSModuleAutoLoadingPreference='None'");
            expect(decoded).toContain("[System.Management.ManagementObjectSearcher]::new(");
            expect(decoded).toContain(
              "SELECT ProcessId,ParentProcessId,CreationDate,CommandLine FROM Win32_Process",
            );
            expect(decoded).toContain(
              "[System.DateTime]::ParseExact($d.Substring(0,21),'yyyyMMddHHmmss.ffffff',$inv,",
            );
            expect(decoded).toContain("[System.Globalization.DateTimeStyles]::AssumeUniversal");
            expect(decoded).toContain("[System.Globalization.DateTimeStyles]::AdjustToUniversal");
            expect(decoded).toContain(
              "$u.AddMinutes(-[int]::Parse($d.Substring(21),$inv)).ToFileTimeUtc().ToString($inv)",
            );
            expect(decoded).not.toContain("ManagementDateTimeConverter");
            expect(decoded).toContain("[Console]::Out.WriteLine($sb.ToString())");
            expect(decoded).not.toContain("Import-Module");
          }

          // observePid works end-to-end when readable.
          mode = "readable";
          const observed = yield* host.observePid!(6100);
          expect(observed?.startTime).toBe(ROOT_START);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "promotes Windows deferrals to confirmed blocks after a repeated failed stop and never lets parallel opens bypass unreadable-file recovery",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const entry: ProviderProcessEntry = {
            version: 1,
            id: "dead-owner-repeat-stop",
            stateDir: realStateDir,
            ownerId: "owner-win",
            owner: { pid: 1000, startTime: OWNER_START },
            root: {
              pid: 4300,
              startTime: ROOT_START,
              pgid: null,
              command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
            },
            ownsRootGroup: false,
            groups: [],
            descendants: [],
            threadId: "t-win-repeat-stop",
            shared: false,
            providerInstanceId: "claude-win",
            recordedAtMs: 1_700_000_000_000,
          };
          writeRawEntry(realStateDir, entry);

          // 1. Repeated failed stop on Windows: first reap sends kill then post-kill poll fails -> defers once.
          //    Second reap sees 4300 STILL alive on initial read, kills again, post-kill poll fails again -> MUST block!
          let readIndex = 0;
          const simRepeat = makeWinSim({
            initialTable: [
              WIN_SERVER_ROW,
              {
                pid: 4300,
                ppid: 1000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ROOT_START,
                command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
              },
            ],
            onReadProcesses: () => {
              readIndex += 1;
              // Reads 1 & 4 are readable initial reads; subsequent post-kill polls fail.
              simRepeat.setUnavailable(readIndex !== 1 && readIndex !== 4);
            },
          });
          const ledgerRepeat = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: simRepeat.host,
            options: { graceMs: 25, confirmMs: 25, pollIntervalMs: 25 },
          });
          const first = yield* ledgerRepeat.reapBeforeRecovery({
            recoveringThreadIds: ["t-win-repeat-stop"],
          });
          expect(first.stoppedPids).toContain(4300);
          expect(first.isBlocked("t-win-repeat-stop")).toBe(false);

          // Force next read to be index 4 (readable initial read, then post-kill polls fail).
          readIndex = 3;
          simRepeat.setUnavailable(false);
          const second = yield* ledgerRepeat.ensureClearedForThread({
            threadId: "t-win-repeat-stop",
            providerInstanceId: "claude-win",
          });
          expect(second.cleared).toBe(false);
          expect(ledgerRepeat.isThreadBlocked("t-win-repeat-stop")).toBe(true);

          // 2. Parallel open while unreadable-file decodes & reaps must stay blocked even if
          //    Open B suspends inside readProcesses while Open A replaces the unreadable-file key
          //    with the confirmed entry block and Open B's read returns undefined.
          const parallelDir = makeTempDir();
          try {
            const realParallelDir = NodeFS.realpathSync(parallelDir);
            const corruptDir = NodePath.join(realParallelDir, "provider-processes");
            NodeFS.mkdirSync(corruptDir, { recursive: true });
            const corruptPath = NodePath.join(corruptDir, "recovering-entry.json");
            NodeFS.writeFileSync(corruptPath, "{not valid json", "utf8");

            const parallelEntry: ProviderProcessEntry = {
              ...entry,
              stateDir: realParallelDir,
            };
            const tableRows: ReadonlyArray<ObservedProcess> = [
              WIN_SERVER_ROW,
              {
                pid: 4300,
                ppid: 1000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ROOT_START,
                command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
              },
            ];
            let inFlightReads = 0;
            let maxInFlightReads = 0;
            let readCall = 0;
            const parallelHost: ProviderProcessLedgerHost = {
              platform: "win32",
              serverPid: 5004,
              uid: null,
              ownerId: "owner-win",
              readProcesses: Effect.sync(() => {
                inFlightReads += 1;
                maxInFlightReads = Math.max(maxInFlightReads, inFlightReads);
                try {
                  readCall += 1;
                  // First open sees live 4300 through stop/confirm (confirmed block);
                  // second concurrent open runs after serialization and gets an unreadable table.
                  if (readCall <= 3) return [...tableRows];
                  return undefined;
                } finally {
                  inFlightReads -= 1;
                }
              }),
              observePid: (pid) => Effect.succeed(tableRows.find((row) => row.pid === pid)),
              signalPosix: () => {},
              killWindowsVerified: () => Effect.void,
              sleep: () => Effect.void,
            };

            const ledgerParallel = yield* ProviderProcessLedger.make({
              stateDir: realParallelDir,
              host: parallelHost,
              options: { graceMs: 25, confirmMs: 25, pollIntervalMs: 25 },
            });
            const startupUnreadable = yield* ledgerParallel.reapBeforeRecovery({
              recoveringThreadIds: ["t-other"],
            });
            expect(startupUnreadable.isBlocked("t-other")).toBe(true);

            // File becomes valid JSON pointing to still-alive 4300 (which does NOT exit on kill).
            NodeFS.writeFileSync(corruptPath, `${JSON.stringify(parallelEntry)}\n`, "utf8");
            const [resA, resB] = yield* Effect.all(
              [
                ledgerParallel.ensureClearedForThread({ threadId: "t-win-repeat-stop" }),
                ledgerParallel.ensureClearedForThread({ threadId: "t-win-repeat-stop" }),
              ],
              { concurrency: 2 },
            );
            expect(maxInFlightReads).toBe(1);
            expect(resA.cleared).toBe(false);
            expect(resB.cleared).toBe(false);
          } finally {
            NodeFS.rmSync(parallelDir, { recursive: true, force: true });
          }

          // 3. Corrupt file -> valid entry + concurrent opens where Open A's post-stop poll fails
          //    (leaving a deferral with stopAttempted=true) and Open B gets a readable table with 4300:
          //    serialization ensures Open B checks the decoded entry and blocks instead of clearing.
          const parallelDeferralDir = makeTempDir();
          try {
            const realParallelDir = NodeFS.realpathSync(parallelDeferralDir);
            const corruptDir = NodePath.join(realParallelDir, "provider-processes");
            NodeFS.mkdirSync(corruptDir, { recursive: true });
            const corruptPath = NodePath.join(corruptDir, "recovering-entry.json");
            NodeFS.writeFileSync(corruptPath, "{not valid json", "utf8");

            const parallelEntry: ProviderProcessEntry = {
              ...entry,
              stateDir: realParallelDir,
            };
            const tableRows: ReadonlyArray<ObservedProcess> = [
              WIN_SERVER_ROW,
              {
                pid: 4300,
                ppid: 1000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ROOT_START,
                command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
              },
            ];
            let call = 0;
            const deferralHost: ProviderProcessLedgerHost = {
              platform: "win32",
              serverPid: 5004,
              uid: null,
              ownerId: "owner-win",
              readProcesses: Effect.sync(() => {
                call += 1;
                // Call 1: startup read (corrupt file blocks regardless).
                // Call 2: Open A initial read sees 4300 alive; Call 3: Open A post-stop poll returns undefined (defers with stopAttempted).
                // Call 4: Open B initial read sees 4300 alive; Call 5: Open B post-stop poll returns undefined (repeat stop -> MUST block).
                if (call === 2 || call === 4) return [...tableRows];
                return undefined;
              }),
              observePid: (pid) => Effect.succeed(tableRows.find((row) => row.pid === pid)),
              signalPosix: () => {},
              killWindowsVerified: () => Effect.void,
              sleep: () => Effect.void,
            };

            const ledgerDeferral = yield* ProviderProcessLedger.make({
              stateDir: realParallelDir,
              host: deferralHost,
              options: { graceMs: 25, confirmMs: 25, pollIntervalMs: 25 },
            });
            yield* ledgerDeferral.reapBeforeRecovery({ recoveringThreadIds: ["t-other"] });
            NodeFS.writeFileSync(corruptPath, `${JSON.stringify(parallelEntry)}\n`, "utf8");
            const [resA, resB] = yield* Effect.all(
              [
                ledgerDeferral.ensureClearedForThread({ threadId: "t-win-repeat-stop" }),
                ledgerDeferral.ensureClearedForThread({ threadId: "t-win-repeat-stop" }),
              ],
              { concurrency: 2 },
            );
            expect(resA.cleared).toBe(true);
            expect(resB.cleared).toBe(false);
            expect(ledgerDeferral.isThreadBlocked("t-win-repeat-stop")).toBe(true);
          } finally {
            NodeFS.rmSync(parallelDeferralDir, { recursive: true, force: true });
          }

          // 4. Shared providerInstanceId after unreadable Windows startup: two concurrent opens
          //    cannot both treat their stop as the first attempt; the second must block even when
          //    its post-stop reads fail.
          const sharedDir = makeTempDir();
          try {
            const realSharedDir = NodeFS.realpathSync(sharedDir);
            const sharedEntryDir = NodePath.join(realSharedDir, "provider-processes");
            NodeFS.mkdirSync(sharedEntryDir, { recursive: true });
            const sharedEntry: ProviderProcessEntry = {
              ...entry,
              id: "win-shared-concurrent-stop",
              stateDir: realSharedDir,
              threadId: undefined,
              shared: true,
              providerInstanceId: "pi-shared-win",
            };
            NodeFS.writeFileSync(
              NodePath.join(sharedEntryDir, `${sharedEntry.id}.json`),
              `${JSON.stringify(sharedEntry)}\n`,
              "utf8",
            );
            const tableRows: ReadonlyArray<ObservedProcess> = [
              WIN_SERVER_ROW,
              {
                pid: 4300,
                ppid: 1000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: ROOT_START,
                command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
              },
            ];
            let call = 0;
            let killCalls = 0;
            const sharedHost: ProviderProcessLedgerHost = {
              platform: "win32",
              serverPid: 5004,
              uid: null,
              ownerId: "owner-win",
              readProcesses: Effect.sync(() => {
                call += 1;
                // Call 1: startup unreadable -> deferred entry
                // Call 2: Open A initial read -> 4300 alive; Call 3: Open A post-stop -> undefined
                // Call 4: Open B initial read -> 4300 alive; Call 5: Open B post-stop -> undefined
                if (call === 2 || call === 4) return [...tableRows];
                return undefined;
              }),
              observePid: (pid) => Effect.succeed(tableRows.find((row) => row.pid === pid)),
              signalPosix: () => {},
              killWindowsVerified: () =>
                Effect.sync(() => {
                  killCalls += 1;
                }),
              sleep: () => Effect.void,
            };
            const ledgerShared = yield* ProviderProcessLedger.make({
              stateDir: realSharedDir,
              host: sharedHost,
              options: { graceMs: 25, confirmMs: 25, pollIntervalMs: 25 },
            });
            const startup = yield* ledgerShared.reapBeforeRecovery({
              recoveringThreadIds: ["t-shared-1", "t-shared-2"],
            });
            expect(startup.blocked).toHaveLength(0);

            const [resA, resB] = yield* Effect.all(
              [
                ledgerShared.ensureClearedForThread({
                  threadId: "t-shared-1",
                  providerInstanceId: "pi-shared-win",
                }),
                ledgerShared.ensureClearedForThread({
                  threadId: "t-shared-2",
                  providerInstanceId: "pi-shared-win",
                }),
              ],
              { concurrency: 2 },
            );
            expect(killCalls).toBe(2);
            expect(resA.cleared).toBe(true);
            expect(resB.cleared).toBe(false);
            expect(ledgerShared.isThreadBlocked("t-shared-1", "pi-shared-win")).toBe(true);
            expect(ledgerShared.isThreadBlocked("t-shared-2", "pi-shared-win")).toBe(true);
          } finally {
            NodeFS.rmSync(sharedDir, { recursive: true, force: true });
          }

          // 5. Cleanup of confirmed-blocked thread entry X alongside ownerless entry Y: when a
          //    grace poll observes X gone while Y stays alive and the final kill poll fails to read
          //    the table, X downgrades to a deferral instead of keeping its own outdated block.
          const downgradeDir = makeTempDir();
          try {
            const realDowngradeDir = NodeFS.realpathSync(downgradeDir);
            const downgradeEntryDir = NodePath.join(realDowngradeDir, "provider-processes");
            NodeFS.mkdirSync(downgradeEntryDir, { recursive: true });
            const entryX: ProviderProcessEntry = {
              ...entry,
              id: "win-downgrade-x",
              stateDir: realDowngradeDir,
              threadId: "t-downgrade-x",
              root: {
                ...entry.root,
                pid: 4301,
              },
            };
            const entryY: ProviderProcessEntry = {
              ...entry,
              id: "win-downgrade-y",
              stateDir: realDowngradeDir,
              threadId: undefined,
              providerInstanceId: undefined,
              shared: false,
              root: {
                ...entry.root,
                pid: 4302,
              },
            };
            NodeFS.writeFileSync(
              NodePath.join(downgradeEntryDir, `${entryX.id}.json`),
              `${JSON.stringify(entryX)}\n`,
              "utf8",
            );
            NodeFS.writeFileSync(
              NodePath.join(downgradeEntryDir, `${entryY.id}.json`),
              `${JSON.stringify(entryY)}\n`,
              "utf8",
            );
            const rowX: ObservedProcess = {
              pid: 4301,
              ppid: 1000,
              pgid: null,
              uid: null,
              zombie: false,
              startTime: ROOT_START,
              command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
            };
            const rowY: ObservedProcess = {
              pid: 4302,
              ppid: 1000,
              pgid: null,
              uid: null,
              zombie: false,
              startTime: ROOT_START,
              command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
            };
            let call = 0;
            const downgradeHost: ProviderProcessLedgerHost = {
              platform: "win32",
              serverPid: 5004,
              uid: null,
              ownerId: "owner-win",
              readProcesses: Effect.sync(() => {
                call += 1;
                // Startup (calls 1-3): both X and Y survive -> both confirmed blocked.
                if (call <= 3) return [WIN_SERVER_ROW, rowX, rowY];
                // ensureClearedForThread initial read (call 4): both X and Y alive.
                if (call === 4) return [WIN_SERVER_ROW, rowX, rowY];
                // Grace poll (call 5): X is gone, Y is still alive -> triggers SIGKILL on Y.
                if (call === 5) return [WIN_SERVER_ROW, rowY];
                // Confirm poll (call 6) and follow-up read (call 7): process table unreadable.
                return undefined;
              }),
              observePid: (pid) =>
                Effect.succeed([WIN_SERVER_ROW, rowX, rowY].find((row) => row.pid === pid)),
              signalPosix: () => {},
              killWindowsVerified: () => Effect.void,
              sleep: () => Effect.void,
            };
            const ledgerDowngrade = yield* ProviderProcessLedger.make({
              stateDir: realDowngradeDir,
              host: downgradeHost,
              options: { graceMs: 25, confirmMs: 25, pollIntervalMs: 25 },
            });
            const startup = yield* ledgerDowngrade.reapBeforeRecovery({
              recoveringThreadIds: ["t-downgrade-x"],
            });
            expect(startup.isBlocked("t-downgrade-x")).toBe(true);

            const retry1 = yield* ledgerDowngrade.ensureClearedForThread({
              threadId: "t-downgrade-x",
            });
            // X was seen gone before the final read failed -> downgraded to a Windows deferral.
            expect(retry1.cleared).toBe(true);
            expect(ledgerDowngrade.isThreadBlocked("t-downgrade-x")).toBe(false);

            // Subsequent open while table remains unreadable is allowed (not stuck on X's old block).
            const retry2 = yield* ledgerDowngrade.ensureClearedForThread({
              threadId: "t-downgrade-x",
            });
            expect(retry2.cleared).toBe(true);
          } finally {
            NodeFS.rmSync(downgradeDir, { recursive: true, force: true });
          }
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "queries, parses non-UTC DMTF offsets, and kills a real child process via pure-.NET Windows PowerShell 5.1",
    () =>
      Effect.gen(function* () {
        const host = yield* makeDefaultHostWithOptions({
          processReadTimeout: "8 seconds",
        }).pipe(Effect.provide(NodeServices.layer));
        if (host.platform !== "win32") return;

        // 1. Verify DMTF offset parsing produces identical UTC FILETIME across EST (-300), IST (+330), UTC (+000),
        //    and distinguishes autumn DST fold (-240 vs -300 by exactly 1 hour = 36,000,000,000 ticks).
        const psExe = NodePath.join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        );
        const dmtfCheckScript = [
          "$ErrorActionPreference='Stop'",
          "$PSModuleAutoLoadingPreference='None'",
          "$inv=[System.Globalization.CultureInfo]::InvariantCulture",
          "$inputs=@('20261228120000.123456-300','20261228223000.123456+330','20261228170000.123456+000','20261101013000.000000-240','20261101013000.000000-300')",
          "$out=foreach($d in $inputs){",
          "$u=[System.DateTime]::ParseExact($d.Substring(0,21),'yyyyMMddHHmmss.ffffff',$inv,([System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal))",
          "$u.AddMinutes(-[int]::Parse($d.Substring(21),$inv)).ToFileTimeUtc().ToString($inv)",
          "}",
          "[Console]::Out.WriteLine(($out -join ','))",
        ].join("\n");
        const dmtfRaw = NodeChildProcess.execFileSync(
          psExe,
          [...windowsPowerShellArgs(dmtfCheckScript)],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        ).trim();
        const [estFt, istFt, utcFt, edtFold, estFold] = dmtfRaw.split(",");
        expect(estFt).toBe(utcFt);
        expect(istFt).toBe(utcFt);
        expect(BigInt(estFold!) - BigInt(edtFold!)).toBe(36_000_000_000n);

        // 2. Spawn a real child process, observe it via pure-.NET WMI, and terminate it via killWindowsVerified.
        const child = NodeChildProcess.spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          {
            stdio: "ignore",
          },
        );
        const childExited = new Promise<boolean>((resolve) => {
          child.once("exit", () => resolve(true));
        });
        try {
          expect(child.pid).toBeDefined();
          const observed = yield* host.observePid!(child.pid!);
          expect(observed).toBeDefined();
          expect(observed!.pid).toBe(child.pid);
          expect(observed!.startTime).toMatch(/^\d+$/u);

          yield* host.killWindowsVerified([{ pid: child.pid!, startTime: observed!.startTime }]);
          const exited = yield* Effect.promise(() => childExited).pipe(
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => false),
          );
          expect(exited).toBe(true);
        } finally {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited via killWindowsVerified.
          }
        }
      }),
  );
});
