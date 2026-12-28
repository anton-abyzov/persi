// @effect-diagnostics nodeBuiltinImport:off - filesystem fixtures for process ledger follow-up tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";

import * as ProviderProcessLedger from "./ProviderProcessLedger.ts";
import {
  isInstalledAppCommand,
  type ObservedProcess,
  type ProviderProcessEntry,
  type ProviderProcessLedgerHost,
} from "./ProviderProcessLedger.ts";

const OWNER_START = "134000000000000000";
const ROOT_START = "134000000010000000";
const CHILD_START = "134000000020000000";

const WIN_SERVER_ROW: ObservedProcess = {
  pid: 5000,
  ppid: 4,
  pgid: null,
  uid: null,
  zombie: false,
  startTime: "134000000050000000",
  command: '"C:\\Program Files\\Persi\\SpecWithCode.exe" bin.mjs serve',
};

function makeTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

function makeWinEntry(
  realStateDir: string,
  overrides: Partial<ProviderProcessEntry> & { readonly id: string; readonly pid: number },
): ProviderProcessEntry {
  const { id, pid, ...rest } = overrides;
  return {
    version: 1,
    id,
    stateDir: realStateDir,
    ownerId: "owner-win",
    owner: { pid: 1000, startTime: OWNER_START },
    root: {
      pid,
      startTime: ROOT_START,
      pgid: null,
      command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
    },
    ownsRootGroup: false,
    groups: [],
    descendants: [],
    threadId: "t-default",
    shared: false,
    recordedAtMs: 1_700_000_000_000,
    ...rest,
  };
}

function writeLedgerEntry(realStateDir: string, entry: ProviderProcessEntry): string {
  const dir = NodePath.join(realStateDir, "provider-processes");
  NodeFS.mkdirSync(dir, { recursive: true });
  const filePath = NodePath.join(dir, `${entry.id}.json`);
  NodeFS.writeFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
  return filePath;
}

describe("ProviderProcessLedger follow-up reproductions", () => {
  it.effect(
    "Finding 1a: unrelated thread session open does not wait on another thread's active recovery lock",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-f1a-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const entryA = makeWinEntry(realStateDir, {
            id: "entry-thread-a",
            pid: 4100,
            threadId: "t-blocked-a",
          });
          writeLedgerEntry(realStateDir, entryA);

          const rowA: ObservedProcess = {
            pid: 4100,
            ppid: 1000,
            pgid: null,
            uid: null,
            zombie: false,
            startTime: ROOT_START,
            command: entryA.root.command,
          };

          const readStarted = yield* Deferred.make<void>();
          const releaseRead = yield* Deferred.make<void>();
          let startupDone = false;

          const host: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 5000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.gen(function* () {
              if (!startupDone) return [WIN_SERVER_ROW, rowA];
              yield* Deferred.succeed(readStarted, undefined);
              yield* Deferred.await(releaseRead);
              return [WIN_SERVER_ROW, rowA];
            }),
            observePid: (pid) =>
              Effect.succeed([WIN_SERVER_ROW, rowA].find((row) => row.pid === pid)),
            signalPosix: () => {},
            killWindowsVerified: () => Effect.void,
            sleep: () => Effect.void,
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 10, confirmMs: 10, pollIntervalMs: 10 },
          });

          const startup = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["t-blocked-a"],
          });
          expect(startup.isBlocked("t-blocked-a")).toBe(true);
          startupDone = true;

          const openAFiber = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-blocked-a" }),
          );
          yield* Deferred.await(readStarted);

          // Thread B is completely unrelated to t-blocked-a and must clear immediately
          // even while t-blocked-a is holding the recovery lock across a slow read.
          let bFinishedBeforeRelease = false;
          const openBFiber = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-unrelated-b" }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  bFinishedBeforeRelease = true;
                }),
              ),
            ),
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const finishedEarly = bFinishedBeforeRelease;

          yield* Deferred.succeed(releaseRead, undefined);
          const resA = yield* Fiber.join(openAFiber);
          const resB = yield* Fiber.join(openBFiber);

          expect(resA.cleared).toBe(false);
          expect(resB.cleared).toBe(true);
          // B must have finished BEFORE releaseRead unblocked A.
          expect(finishedEarly).toBe(true);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 1b: concurrent Windows opens share one failed process-table read while sequential retries read fresh",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-f1b-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const sharedEntry = makeWinEntry(realStateDir, {
            id: "entry-shared-win",
            pid: 4110,
            threadId: undefined,
            shared: true,
          });
          writeLedgerEntry(realStateDir, sharedEntry);

          const firstOpenReadStarted = yield* Deferred.make<void>();
          const releaseFirstOpenRead = yield* Deferred.make<void>();
          let startupDone = false;
          let postStartupReads = 0;
          let tableReadable = false;

          const host: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 5000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.gen(function* () {
              if (!startupDone) return undefined;
              postStartupReads += 1;
              if (postStartupReads === 1) {
                yield* Deferred.succeed(firstOpenReadStarted, undefined);
                yield* Deferred.await(releaseFirstOpenRead);
                return undefined;
              }
              return tableReadable ? [WIN_SERVER_ROW] : undefined;
            }),
            observePid: () => Effect.succeed(undefined),
            signalPosix: () => {},
            killWindowsVerified: () => Effect.void,
            sleep: () => Effect.void,
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 10, confirmMs: 10, pollIntervalMs: 10 },
          });

          // Startup sees unreadable table -> stores shared Windows deferral.
          const startup = yield* ledger.reapBeforeRecovery({ recoveringThreadIds: [] });
          expect(startup.blocked).toEqual([]);
          startupDone = true;

          // Launch 14 concurrent opens (same scenario as review-claude-opus-5-6-9.md).
          const open1 = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-win-0" }),
          );
          yield* Deferred.await(firstOpenReadStarted);

          const concurrentRest = yield* Effect.forEach(
            Array.from({ length: 13 }, (_, idx) => `t-win-${idx + 1}`),
            (threadId) => Effect.forkChild(ledger.ensureClearedForThread({ threadId })),
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          yield* Deferred.succeed(releaseFirstOpenRead, undefined);
          const firstRes = yield* Fiber.join(open1);
          const restRes = yield* Effect.forEach(concurrentRest, Fiber.join);

          expect(firstRes.cleared).toBe(true);
          expect(restRes.every((r) => r.cleared)).toBe(true);
          // All 14 concurrent opens must share the single failed read instead of running 14 reads.
          expect(postStartupReads).toBe(1);

          // A subsequent sequential open after the table recovers must perform a fresh read and clear the entry.
          tableReadable = true;
          const followUp = yield* ledger.ensureClearedForThread({ threadId: "t-win-after" });
          expect(followUp.cleared).toBe(true);
          expect(postStartupReads).toBe(2);
          // Entry file removed once verified exited on the fresh read.
          expect(
            NodeFS.existsSync(
              NodePath.join(realStateDir, "provider-processes", `${sharedEntry.id}.json`),
            ),
          ).toBe(false);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 2: Windows cancelled open on an entry recovered from an unreadable file records stopAttempted before stop",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-f2-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const entry = makeWinEntry(realStateDir, {
            id: "entry-unreadable-cancel",
            pid: 4200,
            threadId: "t-cancel-unreadable",
          });
          const filePath = writeLedgerEntry(realStateDir, entry);
          // Start with corrupt/unreadable content at startup so startup records `unreadable-file:*`.
          NodeFS.writeFileSync(filePath, "{corrupt-transient", "utf8");

          const row: ObservedProcess = {
            pid: 4200,
            ppid: 1000,
            pgid: null,
            uid: null,
            zombie: false,
            startTime: ROOT_START,
            command: entry.root.command,
          };

          const enteredGraceSleep = yield* Deferred.make<void>();
          const hangGrace = yield* Deferred.make<void>();
          let killCalls = 0;
          let phase: "startup" | "open1" | "open2-initial" | "open2-post-stop" = "startup";

          const host: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 5000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.sync(() => {
              if (phase === "startup" || phase === "open1") return [WIN_SERVER_ROW, row];
              if (phase === "open2-initial") {
                phase = "open2-post-stop";
                return [WIN_SERVER_ROW, row];
              }
              return undefined;
            }),
            observePid: (pid) => Effect.succeed([WIN_SERVER_ROW, row].find((r) => r.pid === pid)),
            signalPosix: () => {},
            killWindowsVerified: () =>
              Effect.sync(() => {
                killCalls += 1;
              }),
            sleep: () =>
              Effect.gen(function* () {
                if (phase === "open1") {
                  yield* Deferred.succeed(enteredGraceSleep, undefined);
                  yield* Deferred.await(hangGrace);
                }
              }),
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          });

          const startup = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["t-cancel-unreadable"],
          });
          expect(startup.isBlocked("t-cancel-unreadable")).toBe(true);

          // Now the ledger file becomes valid/readable.
          NodeFS.writeFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
          phase = "open1";

          // Open 1 recovers the file, sends stop, then gets cancelled during grace sleep.
          const open1Fiber = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-cancel-unreadable" }),
          );
          yield* Deferred.await(enteredGraceSleep);
          expect(killCalls).toBe(1);
          yield* Fiber.interrupt(open1Fiber);

          // Open 2 observes PID 4200 still alive (repeat stop attempt), then post-stop polls fail.
          // AC-04 requires blocking because a repeat stop attempt observed the survivor still alive.
          phase = "open2-initial";
          const open2 = yield* ledger.ensureClearedForThread({
            threadId: "t-cancel-unreadable",
          });
          expect(killCalls).toBe(2);
          expect(open2.cleared).toBe(false);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 3: Windows session close deferral added during an open's read is evaluated against the live table",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-f3-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const olderEntry = makeWinEntry(realStateDir, {
            id: "entry-older-t-close",
            pid: 4299,
            threadId: "t-close-race",
          });
          writeLedgerEntry(realStateDir, olderEntry);

          const closingRow: ObservedProcess = {
            pid: 4300,
            ppid: 5000,
            pgid: null,
            uid: null,
            zombie: false,
            startTime: ROOT_START,
            command: '"C:\\Program Files\\nodejs\\node.exe" claude-closing.js',
          };

          const openReadStarted = yield* Deferred.make<void>();
          const releaseOpenRead = yield* Deferred.make<void>();
          let mode: "startup" | "track" | "open-and-close" | "post-close" = "startup";
          const killedPids: Array<number> = [];

          const host: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 5000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.gen(function* () {
              if (mode === "startup") return undefined;
              if (mode === "track") return [WIN_SERVER_ROW, closingRow];
              if (mode === "open-and-close") {
                const alreadyStarted = yield* Deferred.isDone(openReadStarted);
                if (!alreadyStarted) {
                  yield* Deferred.succeed(openReadStarted, undefined);
                  yield* Deferred.await(releaseOpenRead);
                  // Open's table arrives: older 4299 is gone, but closing 4300 is STILL ALIVE!
                  return [WIN_SERVER_ROW, closingRow];
                }
                return undefined;
              }
              // Post-close polls: 4300 refuses to die.
              return [WIN_SERVER_ROW, closingRow];
            }),
            observePid: (pid) =>
              Effect.succeed([WIN_SERVER_ROW, closingRow].find((r) => r.pid === pid)),
            signalPosix: () => {},
            killWindowsVerified: (targets) =>
              Effect.sync(() => {
                for (const t of targets) killedPids.push(t.pid);
              }),
            sleep: () => Effect.void,
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 10, confirmMs: 10, pollIntervalMs: 10 },
          });

          // Startup puts olderEntry as a Windows deferral matching t-close-race.
          yield* ledger.reapBeforeRecovery({ recoveringThreadIds: [] });

          // Track active session 4300 on t-close-race.
          mode = "track";
          const handle = yield* ledger.track({
            pid: 4300,
            threadId: "t-close-race",
          });

          // Open starts reading the process table for t-close-race.
          mode = "open-and-close";
          const openFiber = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-close-race" }),
          );
          yield* Deferred.await(openReadStarted);

          // While open's read is in flight, session 4300 closes and its own table read fails -> stores deferral.
          yield* handle.forgetIfStopped;

          // Now open's table read resolves showing 4300 alive (and 4299 gone).
          mode = "post-close";
          yield* Deferred.succeed(releaseOpenRead, undefined);
          const openRes = yield* Fiber.join(openFiber);

          expect(killedPids).toContain(4300);
          expect(openRes.cleared).toBe(false);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 4: Windows Program Files dotnet.exe and java.exe CLI runtimes are recorded and stopped while GUI apps stay protected",
    () =>
      Effect.gen(function* () {
        expect(
          isInstalledAppCommand('"C:\\Program Files\\dotnet\\dotnet.exe" watch run', "win32"),
        ).toBe(false);
        expect(
          isInstalledAppCommand(
            '"C:\\Program Files\\Java\\jdk-21\\bin\\java.exe" -jar server.jar',
            "win32",
          ),
        ).toBe(false);
        expect(
          isInstalledAppCommand(
            '"C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.4\\bin\\java.exe" -cp . Main',
            "win32",
          ),
        ).toBe(false);
        expect(
          isInstalledAppCommand('"C:\\Program Files\\Go\\bin\\go.exe" test ./...', "win32"),
        ).toBe(false);
        // GUI launchers and desktop apps stay protected.
        expect(
          isInstalledAppCommand(
            '"C:\\Program Files\\Java\\jdk-21\\bin\\javaw.exe" -jar gui.jar',
            "win32",
          ),
        ).toBe(true);
        expect(
          isInstalledAppCommand(
            '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --new-window',
            "win32",
          ),
        ).toBe(true);
        expect(isInstalledAppCommand('"C:\\Program Files\\Persi\\Persi.exe"', "win32")).toBe(true);
        expect(
          isInstalledAppCommand(
            '"C:\\Users\\anton\\AppData\\Local\\Programs\\Python\\Python312\\Scripts\\pytest.exe" -q',
            "win32",
          ),
        ).toBe(false);
        expect(
          isInstalledAppCommand(
            '"C:\\Users\\anton\\AppData\\Local\\Programs\\Python\\Python312\\pythonw.exe" app.py',
            "win32",
          ),
        ).toBe(true);
        expect(isInstalledAppCommand('"C:\\Program Files\\Git\\cmd\\git-gui.exe"', "win32")).toBe(
          true,
        );
        expect(
          isInstalledAppCommand(
            '"C:\\Users\\anton\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe"',
            "win32",
          ),
        ).toBe(true);
        // Extensionless GUI launchers stay protected (round 1 ProbeJavaw).
        expect(
          isInstalledAppCommand(
            '"C:\\Program Files\\Java\\jdk-21\\bin\\javaw" -jar gui.jar',
            "win32",
          ),
        ).toBe(true);
        expect(
          isInstalledAppCommand(
            '"C:\\Users\\anton\\AppData\\Local\\Programs\\Python\\Python312\\pythonw" app.py',
            "win32",
          ),
        ).toBe(true);
        // Other GUI programs inside Git, Java, and Python folders stay protected.
        for (const guiCmd of [
          '"C:\\Program Files\\Git\\git-bash.exe"',
          '"C:\\Program Files\\Git\\usr\\bin\\mintty.exe"',
          '"C:\\Program Files\\Git\\cmd\\gitk.exe"',
          '"C:\\Program Files\\Java\\jdk-21\\bin\\jconsole.exe"',
          '"C:\\Program Files\\Java\\jre8\\bin\\javaws.exe"',
          '"C:\\Users\\anton\\AppData\\Local\\Programs\\Python\\Launcher\\pyw.exe"',
        ]) {
          expect(isInstalledAppCommand(guiCmd, "win32")).toBe(true);
        }
        // Folder rules cover CLI-only toolchain subdirectories (Python Scripts, dotnet SDK).
        expect(
          isInstalledAppCommand(
            '"C:\\Program Files\\Python312\\Scripts\\uvicorn.exe" app:main',
            "win32",
          ),
        ).toBe(false);
        expect(
          isInstalledAppCommand(
            '"C:\\Program Files\\dotnet\\sdk\\8.0.100\\Roslyn\\bincore\\VBCSCompiler.exe"',
            "win32",
          ),
        ).toBe(false);
        // Additional common CLI tools under Program Files are stoppable.
        for (const cliCmd of [
          '"C:\\Program Files\\CMake\\bin\\ctest.exe" --output-on-failure',
          '"C:\\Program Files\\GitHub CLI\\gh.exe" pr status',
          '"C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe" compose up',
          '"C:\\Program Files\\LLVM\\bin\\clang.exe" main.c',
        ]) {
          expect(isInstalledAppCommand(cliCmd, "win32")).toBe(false);
        }

        const stateDir = makeTempDir("persi-ledger-f4-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const table: Array<ObservedProcess> = [
            {
              pid: 1000,
              ppid: 4,
              pgid: null,
              uid: null,
              zombie: false,
              startTime: OWNER_START,
              command: "node.exe server.mjs",
            },
            {
              pid: 4400,
              ppid: 1000,
              pgid: null,
              uid: null,
              zombie: false,
              startTime: ROOT_START,
              command: "cmd.exe /c claude",
            },
            {
              pid: 4401,
              ppid: 4400,
              pgid: null,
              uid: null,
              zombie: false,
              startTime: CHILD_START,
              command: '"C:\\Program Files\\dotnet\\dotnet.exe" watch run',
            },
            {
              pid: 4402,
              ppid: 4400,
              pgid: null,
              uid: null,
              zombie: false,
              startTime: CHILD_START,
              command: '"C:\\Program Files\\Java\\jdk-21\\bin\\java.exe" -jar server.jar',
            },
            {
              pid: 4403,
              ppid: 4400,
              pgid: null,
              uid: null,
              zombie: false,
              startTime: CHILD_START,
              command: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --new-window',
            },
          ];

          const host1: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 1000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.succeed(table),
            observePid: (pid) => Effect.succeed(table.find((r) => r.pid === pid)),
            signalPosix: () => {},
            killWindowsVerified: () => Effect.void,
            sleep: () => Effect.void,
          };

          const ledger1 = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: host1,
          });
          const handle = yield* ledger1.track({ pid: 4400, threadId: "t-win-cli" });
          yield* handle.refreshDescendants(table);

          const dir = NodePath.join(realStateDir, "provider-processes");
          const files = NodeFS.readdirSync(dir).filter((f) => f.endsWith(".json"));
          expect(files).toHaveLength(1);
          const stored = JSON.parse(
            NodeFS.readFileSync(NodePath.join(dir, files[0]!), "utf8"),
          ) as ProviderProcessEntry;
          expect(stored.descendants.map((d) => d.pid).sort((a, b) => a - b)).toEqual([4401, 4402]);

          // Simulate server crash (pid 1000 gone, new server pid 5000 starts) and reap survivors.
          let liveTable = [WIN_SERVER_ROW, ...table.filter((r) => r.pid !== 1000)];
          const killedPids: Array<number> = [];
          const host2: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 5000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.sync(() => liveTable),
            observePid: (pid) => Effect.sync(() => liveTable.find((r) => r.pid === pid)),
            signalPosix: () => {},
            killWindowsVerified: (targets) =>
              Effect.sync(() => {
                const targetSet = new Set(targets.map((t) => t.pid));
                for (const pid of targetSet) killedPids.push(pid);
                liveTable = liveTable.filter((r) => !targetSet.has(r.pid));
              }),
            sleep: () => Effect.void,
          };

          const ledger2 = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: host2,
            options: { graceMs: 10, confirmMs: 10, pollIntervalMs: 10 },
          });
          const reaped = yield* ledger2.reapBeforeRecovery({
            recoveringThreadIds: ["t-win-cli"],
          });
          expect(reaped.blocked).toEqual([]);
          expect(killedPids.sort((a, b) => a - b)).toEqual([4400, 4401, 4402]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 1a guard: unrelated thread open still waits while startup reapBeforeRecovery is running",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-f1a-reap-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const entryA = makeWinEntry(realStateDir, {
            id: "entry-reap-busy",
            pid: 4105,
            threadId: "t-reap-a",
          });
          writeLedgerEntry(realStateDir, entryA);

          const reapReadStarted = yield* Deferred.make<void>();
          const releaseReapRead = yield* Deferred.make<void>();

          const host: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 5000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.gen(function* () {
              yield* Deferred.succeed(reapReadStarted, undefined);
              yield* Deferred.await(releaseReapRead);
              return [WIN_SERVER_ROW];
            }),
            observePid: () => Effect.succeed(undefined),
            signalPosix: () => {},
            killWindowsVerified: () => Effect.void,
            sleep: () => Effect.void,
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 10, confirmMs: 10, pollIntervalMs: 10 },
          });

          const reapFiber = yield* Effect.forkChild(
            ledger.reapBeforeRecovery({ recoveringThreadIds: ["t-reap-a"] }),
          );
          yield* Deferred.await(reapReadStarted);

          let unrelatedFinishedEarly = false;
          const openFiber = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-unrelated-during-reap" }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  unrelatedFinishedEarly = true;
                }),
              ),
            ),
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(unrelatedFinishedEarly).toBe(false);

          yield* Deferred.succeed(releaseReapRead, undefined);
          yield* Fiber.join(reapFiber);
          const openRes = yield* Fiber.join(openFiber);
          expect(openRes.cleared).toBe(true);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 2 (directory): Windows cancelled open on an entry recovered from an unreadable ledger directory records stopAttempted before stop",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-f2-dir-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const entry = makeWinEntry(realStateDir, {
            id: "entry-unreadable-dir-cancel",
            pid: 4205,
            threadId: "t-cancel-dir",
          });
          writeLedgerEntry(realStateDir, entry);
          const ledgerDir = NodePath.join(realStateDir, "provider-processes");

          const row: ObservedProcess = {
            pid: 4205,
            ppid: 1000,
            pgid: null,
            uid: null,
            zombie: false,
            startTime: ROOT_START,
            command: entry.root.command,
          };

          const enteredGraceSleep = yield* Deferred.make<void>();
          const hangGrace = yield* Deferred.make<void>();
          let killCalls = 0;
          let phase: "startup" | "open1" | "open2-initial" | "open2-post-stop" = "startup";

          const host: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 5000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.sync(() => {
              if (phase === "startup" || phase === "open1") return [WIN_SERVER_ROW, row];
              if (phase === "open2-initial") {
                phase = "open2-post-stop";
                return [WIN_SERVER_ROW, row];
              }
              return undefined;
            }),
            observePid: (pid) => Effect.succeed([WIN_SERVER_ROW, row].find((r) => r.pid === pid)),
            signalPosix: () => {},
            killWindowsVerified: () =>
              Effect.sync(() => {
                killCalls += 1;
              }),
            sleep: () =>
              Effect.gen(function* () {
                if (phase === "open1") {
                  yield* Deferred.succeed(enteredGraceSleep, undefined);
                  yield* Deferred.await(hangGrace);
                }
              }),
          };

          const baseFs = yield* FileSystem.FileSystem;
          let dirUnreadable = true;
          const wrappedFs: FileSystem.FileSystem = {
            ...baseFs,
            readDirectory: (target, options) =>
              dirUnreadable && target === ledgerDir
                ? baseFs.readDirectory(NodePath.join(ledgerDir, "__unreadable__"), options)
                : baseFs.readDirectory(target, options),
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 50, confirmMs: 50, pollIntervalMs: 25 },
          }).pipe(Effect.provideService(FileSystem.FileSystem, wrappedFs));

          const startup = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["t-cancel-dir"],
          });
          expect(startup.isBlocked("t-cancel-dir")).toBe(true);
          dirUnreadable = false;

          phase = "open1";
          const open1Fiber = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-cancel-dir" }),
          );
          yield* Deferred.await(enteredGraceSleep);
          expect(killCalls).toBe(1);
          yield* Fiber.interrupt(open1Fiber);

          phase = "open2-initial";
          const open2 = yield* ledger.ensureClearedForThread({ threadId: "t-cancel-dir" });
          expect(killCalls).toBe(2);
          expect(open2.cleared).toBe(false);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Finding 3 (unobserved-pid): Windows unobserved-pid deferral added during an open's read blocks when live in the open's table",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-f3-unobs-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const olderEntry = makeWinEntry(realStateDir, {
            id: "entry-older-t-unobs",
            pid: 4310,
            threadId: "t-unobs-race",
          });
          writeLedgerEntry(realStateDir, olderEntry);

          const unobservedRow: ObservedProcess = {
            pid: 4311,
            ppid: 5000,
            pgid: null,
            uid: null,
            zombie: false,
            startTime: ROOT_START,
            command: '"C:\\Program Files\\nodejs\\node.exe" claude-unobs.js',
          };

          const openReadStarted = yield* Deferred.make<void>();
          const releaseOpenRead = yield* Deferred.make<void>();
          let mode: "startup" | "track-unobserved" | "open-and-close" | "post-close" = "startup";

          const host: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 5000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.gen(function* () {
              if (mode === "startup" || mode === "track-unobserved") return undefined;
              if (mode === "post-close") return [WIN_SERVER_ROW, unobservedRow];
              const alreadyStarted = yield* Deferred.isDone(openReadStarted);
              if (!alreadyStarted) {
                yield* Deferred.succeed(openReadStarted, undefined);
                yield* Deferred.await(releaseOpenRead);
                return [WIN_SERVER_ROW, unobservedRow];
              }
              return undefined;
            }),
            observePid: () => Effect.succeed(undefined),
            signalPosix: () => {},
            killWindowsVerified: () => Effect.void,
            sleep: () => Effect.void,
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 10, confirmMs: 10, pollIntervalMs: 10 },
          });

          yield* ledger.reapBeforeRecovery({ recoveringThreadIds: [] });

          // Track PID 4311 while observePid/readProcesses fail -> creates an unobserved-pid handle.
          mode = "track-unobserved";
          const handle = yield* ledger.track({ pid: 4311, threadId: "t-unobs-race" });

          mode = "open-and-close";
          const openFiber = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-unobs-race" }),
          );
          yield* Deferred.await(openReadStarted);

          // Concurrent close fails to read the process table -> stores an unobserved-pid Windows deferral.
          yield* handle.forgetIfStopped;

          // Open's table arrives and the fresh post-close read confirms PID 4311 is still alive -> must promote and block Open 1.
          mode = "post-close";
          yield* Deferred.succeed(releaseOpenRead, undefined);
          const openRes = yield* Fiber.join(openFiber);
          expect(openRes.cleared).toBe(false);
          if (!openRes.cleared) {
            expect(openRes.survivingPids).toContain(4311);
          }
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 1 P1: Windows stale open snapshot does not falsely block after concurrent close stops process and table turns unreadable",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-p1-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          writeLedgerEntry(
            realStateDir,
            makeWinEntry(realStateDir, { id: "entry-old-p1", pid: 4299, threadId: "t-p1" }),
          );
          const closingRow: ObservedProcess = {
            pid: 4300,
            ppid: 5000,
            pgid: null,
            uid: null,
            zombie: false,
            startTime: ROOT_START,
            command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
          };
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let mode: "startup" | "open" | "close" | "unreadable" = "startup";
          let alive = true;

          const host: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 5000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.gen(function* () {
              if (mode === "startup") return undefined;
              if (mode === "open") {
                const snap = [WIN_SERVER_ROW, closingRow];
                mode = "close";
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                return snap;
              }
              if (mode === "close") {
                mode = "unreadable";
                return alive ? [WIN_SERVER_ROW, closingRow] : [WIN_SERVER_ROW];
              }
              return undefined;
            }),
            observePid: (pid) =>
              Effect.succeed([WIN_SERVER_ROW, closingRow].find((r) => r.pid === pid)),
            signalPosix: () => {},
            killWindowsVerified: () =>
              Effect.sync(() => {
                alive = false;
              }),
            sleep: () => Effect.void,
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 10, confirmMs: 10, pollIntervalMs: 10 },
          });
          yield* ledger.reapBeforeRecovery({ recoveringThreadIds: [] });
          const handle = yield* ledger.track({ pid: 4300, threadId: "t-p1" });

          mode = "open";
          const openFiber = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-p1" }),
          );
          yield* Deferred.await(started);
          yield* handle.forgetIfStopped;
          yield* Deferred.succeed(release, undefined);

          const res1 = yield* Fiber.join(openFiber);
          const res2 = yield* ledger.ensureClearedForThread({ threadId: "t-p1" });
          expect([res1.cleared, res2.cleared]).toEqual([true, true]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 1 P2: Windows open overlapping an in-flight healthy close does not count it as a prior failed stop",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-p2-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const closingRow: ObservedProcess = {
            pid: 4300,
            ppid: 5000,
            pgid: null,
            uid: null,
            zombie: false,
            startTime: ROOT_START,
            command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
          };
          const inKill = yield* Deferred.make<void>();
          const goKill = yield* Deferred.make<void>();
          let alive = true;
          let kills = 0;
          let readable = true;

          const host: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 5000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.sync(() =>
              readable ? (alive ? [WIN_SERVER_ROW, closingRow] : [WIN_SERVER_ROW]) : undefined,
            ),
            observePid: (pid) =>
              Effect.succeed([WIN_SERVER_ROW, closingRow].find((r) => r.pid === pid)),
            signalPosix: () => {},
            killWindowsVerified: () =>
              Effect.gen(function* () {
                kills += 1;
                if (kills === 1) {
                  yield* Deferred.succeed(inKill, undefined);
                  yield* Deferred.await(goKill);
                }
                alive = false;
                readable = false;
              }),
            sleep: () => Effect.void,
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 10, confirmMs: 10, pollIntervalMs: 10 },
          });
          const handle = yield* ledger.track({ pid: 4300, threadId: "t-p2" });
          const closeFiber = yield* Effect.forkChild(handle.forgetIfStopped);
          yield* Deferred.await(inKill);

          const res1 = yield* ledger.ensureClearedForThread({ threadId: "t-p2" });
          yield* Deferred.succeed(goKill, undefined);
          yield* Fiber.join(closeFiber);
          const res2 = yield* ledger.ensureClearedForThread({ threadId: "t-p2" });

          expect([res1.cleared, res2.cleared]).toEqual([true, true]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 1 P3: POSIX open whose late check meets an in-flight healthy close does not fail on a temporary stop record",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-p3-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          writeLedgerEntry(realStateDir, {
            ...makeWinEntry(realStateDir, { id: "entry-old-p3", pid: 4299, threadId: "t-p3" }),
            root: { pid: 4299, startTime: ROOT_START, pgid: 4299, command: "node claude.js" },
          });
          const serverRow: ObservedProcess = {
            pid: 5000,
            ppid: 1,
            pgid: 5000,
            uid: 501,
            zombie: false,
            startTime: "134000000050000000",
            command: "node bin.mjs",
          };
          const closingRow: ObservedProcess = {
            pid: 4300,
            ppid: 5000,
            pgid: 4300,
            uid: 501,
            zombie: false,
            startTime: ROOT_START,
            command: "node claude.js",
          };
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const inGrace = yield* Deferred.make<void>();
          const goGrace = yield* Deferred.make<void>();
          let mode: "startup" | "open" | "normal" = "startup";
          let alive = true;

          const host: ProviderProcessLedgerHost = {
            platform: "darwin",
            serverPid: 5000,
            uid: 501,
            ownerId: "owner-win",
            readProcesses: Effect.gen(function* () {
              if (mode === "startup") return undefined;
              const snap = alive ? [serverRow, closingRow] : [serverRow];
              if (mode === "open") {
                mode = "normal";
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              return snap;
            }),
            observePid: (pid) => Effect.succeed([serverRow, closingRow].find((r) => r.pid === pid)),
            signalPosix: () => {
              alive = false;
            },
            killWindowsVerified: () => Effect.void,
            sleep: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(inGrace, undefined);
                yield* Deferred.await(goGrace);
              }),
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 10, confirmMs: 10, pollIntervalMs: 10 },
          });
          yield* ledger.reapBeforeRecovery({ recoveringThreadIds: [] });
          const handle = yield* ledger.track({ pid: 4300, threadId: "t-p3" });

          mode = "open";
          const openFiber = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-p3" }),
          );
          yield* Deferred.await(started);
          const closeFiber = yield* Effect.forkChild(handle.forgetIfStopped);
          yield* Deferred.await(inGrace);
          yield* Deferred.succeed(release, undefined);

          const res = yield* Fiber.join(openFiber);
          yield* Deferred.succeed(goGrace, undefined);
          yield* Fiber.join(closeFiber);
          expect(res.cleared).toBe(true);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 1 P4: Windows stale open snapshot does not promote an unobserved-pid deferral when fresh post-close read is unreadable",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-p4-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          writeLedgerEntry(
            realStateDir,
            makeWinEntry(realStateDir, { id: "entry-old-p4", pid: 4299, threadId: "t-p4" }),
          );
          const exitedRow: ObservedProcess = {
            pid: 4300,
            ppid: 5000,
            pgid: null,
            uid: null,
            zombie: false,
            startTime: ROOT_START,
            command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
          };
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let mode: "startup" | "open" | "unreadable" = "startup";

          const host: ProviderProcessLedgerHost = {
            platform: "win32",
            serverPid: 5000,
            uid: null,
            ownerId: "owner-win",
            readProcesses: Effect.gen(function* () {
              if (mode === "open") {
                mode = "unreadable";
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                return [WIN_SERVER_ROW, exitedRow];
              }
              return undefined;
            }),
            observePid: () => Effect.succeed(undefined),
            signalPosix: () => {},
            killWindowsVerified: () => Effect.void,
            sleep: () => Effect.void,
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 10, confirmMs: 10, pollIntervalMs: 10 },
          });
          yield* ledger.reapBeforeRecovery({ recoveringThreadIds: [] });
          const handle = yield* ledger.track({ pid: 4300, threadId: "t-p4" });

          mode = "open";
          const openFiber = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-p4" }),
          );
          yield* Deferred.await(started);
          yield* handle.forgetIfStopped;
          yield* Deferred.succeed(release, undefined);

          const res1 = yield* Fiber.join(openFiber);
          const res2 = yield* ledger.ensureClearedForThread({ threadId: "t-p4" });
          expect([res1.cleared, res2.cleared]).toEqual([true, true]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "Round 1 POSIX fresh read: queued POSIX opens do not share a transient failed process-table read",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("persi-ledger-posix-read-");
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          writeLedgerEntry(realStateDir, {
            ...makeWinEntry(realStateDir, {
              id: "entry-shared-posix",
              pid: 4510,
              threadId: undefined,
              shared: true,
            }),
            root: { pid: 4510, startTime: ROOT_START, pgid: 4510, command: "node codex.js" },
          });
          const serverRow: ObservedProcess = {
            pid: 5000,
            ppid: 1,
            pgid: 5000,
            uid: 501,
            zombie: false,
            startTime: "134000000050000000",
            command: "node bin.mjs",
          };
          const firstStarted = yield* Deferred.make<void>();
          const releaseFirst = yield* Deferred.make<void>();
          let startupDone = false;
          let postStartupReads = 0;

          const host: ProviderProcessLedgerHost = {
            platform: "darwin",
            serverPid: 5000,
            uid: 501,
            ownerId: "owner-win",
            readProcesses: Effect.gen(function* () {
              if (!startupDone) return undefined;
              postStartupReads += 1;
              if (postStartupReads === 1) {
                yield* Deferred.succeed(firstStarted, undefined);
                yield* Deferred.await(releaseFirst);
                return undefined;
              }
              return [serverRow];
            }),
            observePid: () => Effect.succeed(undefined),
            signalPosix: () => {},
            killWindowsVerified: () => Effect.void,
            sleep: () => Effect.void,
          };

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host,
            options: { graceMs: 10, confirmMs: 10, pollIntervalMs: 10 },
          });
          yield* ledger.reapBeforeRecovery({ recoveringThreadIds: [] });
          startupDone = true;

          const open1 = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-posix-1" }),
          );
          yield* Deferred.await(firstStarted);
          const open2 = yield* Effect.forkChild(
            ledger.ensureClearedForThread({ threadId: "t-posix-2" }),
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          yield* Deferred.succeed(releaseFirst, undefined);
          const res1 = yield* Fiber.join(open1);
          const res2 = yield* Fiber.join(open2);

          expect(res1.cleared).toBe(false);
          expect(res2.cleared).toBe(true);
          expect(postStartupReads).toBe(2);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
