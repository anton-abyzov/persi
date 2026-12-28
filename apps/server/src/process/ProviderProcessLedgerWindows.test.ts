// @effect-diagnostics nodeBuiltinImport:off - filesystem fixtures for Windows process ledger regression tests.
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

  it("encodes Windows PowerShell scripts with -InputFormat None and UTF-16LE -EncodedCommand", () => {
    const script = 'Get-CimInstance Win32_Process -Filter "ProcessId=5004"';
    const args = windowsPowerShellArgs(script);
    expect(args.slice(0, 7)).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-InputFormat",
      "None",
      "-OutputFormat",
      "Text",
      "-EncodedCommand",
    ]);
    const decoded = Buffer.from(args[7]!, "base64").toString("utf16le");
    expect(decoded).toBe(script);
  });

  it.effect(
    "allows Windows session open after unreadable probe and thread closes while preserving protection once readable",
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
          // No stale block was registered for the unreadable probe, so session open needs zero reads.
          expect(sim.getReadCount()).toBe(readsBeforeOpen);

          // 2. Tracked thread process closes while table is unreadable, then opens while STILL unreadable.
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

          // 3. Tracked thread closes during a transient unreadable blip, then table recovers before open:
          //    surviving process 4100 MUST still be reaped before opening the replacement session!
          sim.setUnavailable(false);
          const trackedTransient = yield* ledger.track({
            pid: 4100,
            threadId: "t-win-transient",
            providerInstanceId: "e2e-fake",
          });
          sim.setUnavailable(true);
          yield* trackedTransient.forgetIfStopped;

          sim.setUnavailable(false);
          const clearedAfterRecovery = yield* ledger.ensureClearedForThread({
            threadId: "t-win-transient",
            providerInstanceId: "e2e-fake",
          });
          expect(clearedAfterRecovery).toEqual({ cleared: true });
          expect(sim.winKills).toEqual([[{ pid: 4100, startTime: ROOT_START }]]);
          expect(sim.getTable().map((r) => r.pid)).toEqual([5004, 8852]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not block Windows recovery or session open when OS table is unreadable, but still blocks confirmed live survivors",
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

          // Case A: Table unreadable at startup AND at session open -> session still opens.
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
          // Ledger file preserved on disk so a future readable startup can clean it up.
          expect(listEntryFiles(realStateDir)).toEqual(["4200-1-win-crash.json"]);

          // Case B: Table unreadable at startup, then readable at session open with a stubborn survivor -> BLOCKS!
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
            // Kill does NOT remove 4200 (simulates stubborn survivor).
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

          // Process list becomes readable: 4200 is confirmed alive and survives kill -> blocks duplicate agent!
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
          expect(simStubborn.winKills.length).toBeGreaterThan(0);

          // Confirmed live survivor stays blocked even if the table blips unreadable right afterward.
          simStubborn.setUnavailable(true);
          const stillBlocked = yield* ledgerB.ensureClearedForThread({
            threadId: "t-win-crash",
            providerInstanceId: "claude-win",
          });
          expect(stillBlocked.cleared).toBe(false);

          // Case C: Readable at startup, kill runs, post-kill poll times out/unreadable -> does not deadlock open.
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
    "handles timed-out Windows PowerShell reads in makeDefaultHost without blocking session opens",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const observedArgs: Array<ReadonlyArray<string>> = [];
          let mode: "timeout" | "readable" = "timeout";

          const winJson = JSON.stringify([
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
              return Effect.succeed(winJson);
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

          // Every Windows PowerShell call used -InputFormat None and -EncodedCommand.
          expect(observedArgs.length).toBeGreaterThanOrEqual(2);
          for (const args of observedArgs) {
            expect(args).toContain("-InputFormat");
            expect(args).toContain("None");
            expect(args).toContain("-EncodedCommand");
          }

          // Once PowerShell responds normally, observePid + readProcesses work end-to-end.
          mode = "readable";
          const readableRows = yield* host.readProcesses;
          expect(readableRows?.map((r) => r.pid)).toEqual([5004, 6100]);
          const observed = yield* host.observePid!(6100);
          expect(observed?.startTime).toBe(ROOT_START);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
