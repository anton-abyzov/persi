// @effect-diagnostics nodeBuiltinImport:off - live OS process crash-repro harness uses Node child_process/fs/path.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { NodeServices } from "@effect/platform-node";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it, vi } from "@effect/vitest";

import * as ProviderProcessLedger from "./ProviderProcessLedger.ts";
import {
  commandsCompatible,
  isSystemProtectedCommand,
  parseDarwinProcessTable,
  parseDarwinPsEnvironments,
  parseLinuxProcStat,
  parseProcEnvironString,
  type ObservedProcess,
  type PosixSignalTarget,
  type ProcessEnvTags,
  type ProviderProcessEntry,
  type ProviderProcessLedgerHost,
} from "./ProviderProcessLedger.ts";

const makeTempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-ledger-test-"));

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

const killPidQuietly = (pid: number): void => {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ignore
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore
  }
};

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
};

const waitForCondition = async (
  predicate: () => boolean,
  timeoutMs = 5_000,
  stepMs = 50,
): Promise<boolean> => {
  await vi.waitFor(
    () => {
      if (!predicate()) throw new Error("Condition not yet met");
    },
    { timeout: timeoutMs, interval: stepMs },
  );
  return true;
};

const makeSimulatedHost = (input: {
  readonly platform?: NodeJS.Platform;
  readonly serverPid?: number;
  readonly uid?: number | null;
  readonly ownerId?: string;
  readonly initialTable: ReadonlyArray<ObservedProcess>;
  readonly envMap?: ReadonlyMap<number, ProcessEnvTags>;
  readonly onSignal?: (
    target: PosixSignalTarget,
    signal: NodeJS.Signals,
    table: Array<ObservedProcess>,
  ) => void;
  readonly onWindowsKill?: (
    targets: ReadonlyArray<{ readonly pid: number; readonly startTime: string }>,
    table: Array<ObservedProcess>,
  ) => void;
}) => {
  let table: Array<ObservedProcess> = [...input.initialTable];
  let tableUnavailable = false;
  const signals: Array<{ readonly target: PosixSignalTarget; readonly signal: NodeJS.Signals }> =
    [];
  const winKills: Array<ReadonlyArray<{ readonly pid: number; readonly startTime: string }>> = [];
  const platform = input.platform ?? "darwin";
  const serverPid = input.serverPid ?? 900;

  const host: ProviderProcessLedgerHost = {
    platform,
    serverPid,
    uid: input.uid !== undefined ? input.uid : platform === "win32" ? null : 501,
    ownerId: input.ownerId ?? "owner-test-instance",
    readProcesses: Effect.sync(() => (tableUnavailable ? undefined : [...table])),
    observePid: (pid) =>
      Effect.sync(() => (tableUnavailable ? undefined : table.find((row) => row.pid === pid))),
    ...(input.envMap !== undefined
      ? {
          readProcessEnvironment: () => Effect.sync(() => input.envMap),
        }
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
  };

  return {
    host,
    signals,
    winKills,
    getTable: () => table,
    setTable: (next: ReadonlyArray<ObservedProcess>) => {
      table = [...next];
    },
    setTableUnavailable: (unavailable: boolean) => {
      tableUnavailable = unavailable;
    },
  };
};

describe("ProviderProcessLedger parsing & identity helpers", () => {
  it("parses real macOS padded ps lstart output and detects zombies", () => {
    // Real macOS `ps -ww -o pid=,ppid=,pgid=,uid=,stat=,lstart=,args=` pads lstart with extra spaces.
    const output = [
      "  100     1   100   501 S    Sun Dec 27 23:01:02 2026    /usr/local/bin/node /app/server.mjs",
      "  200   100   200   501 Z    Sun Dec 27 23:01:05 2026    (claude)",
      "  300     1   300   501 SN   Sun Dec 27 23:01:09 2026    /opt/homebrew/bin/codex app-server --listen stdio://",
    ].join("\n");
    const rows = parseDarwinProcessTable(output);
    expect(rows).toEqual([
      {
        pid: 100,
        ppid: 1,
        pgid: 100,
        uid: 501,
        zombie: false,
        startTime: "Sun Dec 27 23:01:02 2026",
        command: "/usr/local/bin/node /app/server.mjs",
      },
      {
        pid: 200,
        ppid: 100,
        pgid: 200,
        uid: 501,
        zombie: true,
        startTime: "Sun Dec 27 23:01:05 2026",
        command: "(claude)",
      },
      {
        pid: 300,
        ppid: 1,
        pgid: 300,
        uid: 501,
        zombie: false,
        startTime: "Sun Dec 27 23:01:09 2026",
        command: "/opt/homebrew/bin/codex app-server --listen stdio://",
      },
    ]);
  });

  it("parses Linux /proc/<pid>/stat with parentheses in comm, status UID, and NUL cmdline", () => {
    const stat =
      "4321 (node (worker)) S 1 4321 4321 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 4 0 9876543 100000 500";
    const status = "Name:\tnode\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\n";
    const cmdline = "/usr/bin/node\0/opt/persi/provider.mjs\0--stdio\0";
    expect(parseLinuxProcStat(4321, stat, status, cmdline)).toEqual({
      pid: 4321,
      ppid: 1,
      pgid: 4321,
      uid: 1000,
      zombie: false,
      startTime: "9876543",
      command: "/usr/bin/node /opt/persi/provider.mjs --stdio",
    });
  });

  it("parses macOS ps -E from padded ps table rows and Linux /proc environ tags safely", () => {
    const paddedPs =
      "  555     1   555   501 S    Sun Dec 27 23:01:02 2026    /usr/bin/node /tmp/worker.mjs\n";
    const processes = parseDarwinProcessTable(paddedPs);
    const psE =
      "  555 /usr/bin/node /tmp/worker.mjs SPECWEAVE_STUDIO_PROCESS_OWNER=owner-1 SPECWEAVE_STUDIO_THREAD_ID=thread-9\n";
    const darwinTags = parseDarwinPsEnvironments(psE, processes);
    expect(darwinTags.get(555)).toEqual({ ownerId: "owner-1", threadId: "thread-9" });

    expect(
      isSystemProtectedCommand("/System/Library/CoreServices/Finder.app/Finder", "darwin"),
    ).toBe(true);
    expect(
      isSystemProtectedCommand(
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "darwin",
      ),
    ).toBe(true);
    expect(isSystemProtectedCommand("/Applications/Persi.app/Contents/MacOS/Persi", "darwin")).toBe(
      true,
    );
    expect(
      isSystemProtectedCommand(
        "/Users/anton/Applications/Custom.app/Contents/MacOS/Custom",
        "darwin",
      ),
    ).toBe(true);
    expect(isSystemProtectedCommand("/opt/homebrew/bin/claude --stdio", "darwin")).toBe(false);

    const linuxTags = parseProcEnvironString(
      "PATH=/usr/bin\0SPECWEAVE_STUDIO_PROCESS_OWNER=owner-2\0SPECWEAVE_STUDIO_THREAD_ID=thread-3\0PERSI_KEEP_PROCESS=1\0",
    );
    expect(linuxTags).toEqual({ ownerId: "owner-2", threadId: "thread-3", keep: true });
  });

  it("distinguishes same-interpreter PID reuse from process.title rewrites", () => {
    expect(commandsCompatible("node /tmp/provider-a.mjs", "node /tmp/unrelated-b.mjs")).toBe(false);
    expect(commandsCompatible("node /tmp/provider-a.mjs", "node /tmp/provider-a.mjs --flag")).toBe(
      true,
    );
    expect(
      commandsCompatible("/usr/local/bin/node /opt/homebrew/bin/claude --stdio", "claude"),
    ).toBe(true);
    expect(
      commandsCompatible("/opt/homebrew/bin/codex app-server", "/usr/bin/python3 app.py"),
    ).toBe(false);
  });
});

describe("ProviderProcessLedger simulated crash recovery", () => {
  it.effect(
    "escalates SIGTERM -> SIGKILL for stubborn detached providers and escaped descendants",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const start = "Sun Dec 27 23:05:00 2026";
          writeRawEntry(realStateDir, {
            version: 1,
            id: "200-1-stubborn",
            stateDir: realStateDir,
            owner: { pid: 100, startTime: "Sun Dec 27 23:00:00 2026" },
            root: {
              pid: 200,
              startTime: start,
              pgid: 200,
              command: "/opt/homebrew/bin/claude --stdio",
              uid: 501,
            },
            ownsRootGroup: true,
            groups: [201],
            descendants: [
              {
                pid: 201,
                startTime: "Sun Dec 27 23:05:02 2026",
                pgid: 201,
                command: "/bin/sh -c stubborn-tool",
                uid: 501,
              },
            ],
            threadId: "thread-stubborn",
            shared: false,
            providerInstanceId: "claude-default",
            recordedAtMs: 1_000,
          });

          const sim = makeSimulatedHost({
            serverPid: 900,
            initialTable: [
              {
                pid: 1,
                ppid: 0,
                pgid: 1,
                uid: 0,
                zombie: false,
                startTime: start,
                command: "/sbin/launchd",
              },
              {
                pid: 900,
                ppid: 1,
                pgid: 900,
                uid: 501,
                zombie: false,
                startTime: "Sun Dec 27 23:09:00 2026",
                command: "node server.mjs",
              },
              {
                pid: 200,
                ppid: 1,
                pgid: 200,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "/opt/homebrew/bin/claude --stdio",
              },
              {
                pid: 201,
                ppid: 1,
                pgid: 201,
                uid: 501,
                zombie: false,
                startTime: "Sun Dec 27 23:05:02 2026",
                command: "/bin/sh -c stubborn-tool",
              },
              {
                pid: 202,
                ppid: 201,
                pgid: 201,
                uid: 501,
                zombie: false,
                startTime: "Sun Dec 27 23:05:03 2026",
                command: "sleep 300",
              },
            ],
            onSignal: (target, signal, table) => {
              // Stubborn processes ignore SIGTERM, die only on SIGKILL.
              if (signal !== "SIGKILL") return;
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
            options: { graceMs: 200, confirmMs: 200, pollIntervalMs: 100 },
          });

          const result = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["thread-stubborn"],
          });

          expect(result.clearedEntries).toBe(1);
          expect(result.blocked).toEqual([]);
          expect(result.isBlocked("thread-stubborn")).toBe(false);
          expect([...result.stoppedPids].sort((a, b) => a - b)).toEqual([200, 201, 202]);
          expect(sim.signals.some((s) => s.signal === "SIGTERM")).toBe(true);
          expect(sim.signals.some((s) => s.signal === "SIGKILL")).toBe(true);
          expect(listEntryFiles(realStateDir)).toEqual([]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never signals a PID-reused process or reused PGID", () =>
    Effect.gen(function* () {
      const stateDir = makeTempDir();
      try {
        const realStateDir = NodeFS.realpathSync(stateDir);
        writeRawEntry(realStateDir, {
          version: 1,
          id: "300-1-reused",
          stateDir: realStateDir,
          owner: { pid: 100, startTime: "Sun Dec 27 22:00:00 2026" },
          root: {
            pid: 300,
            startTime: "Sun Dec 27 22:05:00 2026",
            pgid: 300,
            command: "/usr/local/bin/node /app/provider.mjs",
            uid: 501,
          },
          ownsRootGroup: true,
          groups: [],
          descendants: [
            {
              pid: 301,
              startTime: "Sun Dec 27 22:05:01 2026",
              pgid: 301,
              command: "/usr/local/bin/node /app/tool.mjs",
              uid: 501,
            },
          ],
          threadId: "thread-reused",
          shared: false,
          recordedAtMs: 1_000,
        });

        const sim = makeSimulatedHost({
          serverPid: 900,
          initialTable: [
            {
              pid: 900,
              ppid: 1,
              pgid: 900,
              uid: 501,
              zombie: false,
              startTime: "Sun Dec 27 23:09:00 2026",
              command: "node server.mjs",
            },
            // Same PID + same PGID, but different startTime!
            {
              pid: 300,
              ppid: 1,
              pgid: 300,
              uid: 501,
              zombie: false,
              startTime: "Sun Dec 27 23:08:50 2026",
              command: "/usr/local/bin/node /app/provider.mjs",
            },
            // Same PID + same startTime, but different UID (must NEVER be signalled).
            {
              pid: 301,
              ppid: 1,
              pgid: 301,
              uid: 502,
              zombie: false,
              startTime: "Sun Dec 27 22:05:01 2026",
              command: "/usr/local/bin/node /app/tool.mjs",
            },
          ],
        });

        const ledger = yield* ProviderProcessLedger.make({
          stateDir: realStateDir,
          host: sim.host,
          options: { graceMs: 100, confirmMs: 100, pollIntervalMs: 50 },
        });

        const result = yield* ledger.reapBeforeRecovery({
          recoveringThreadIds: ["thread-reused"],
        });

        expect(sim.signals).toEqual([]);
        expect(result.clearedEntries).toBe(1);
        expect(result.blocked).toEqual([]);
        expect(listEntryFiles(realStateDir)).toEqual([]);
      } finally {
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "still matches and stops a provider that exec()d in place (env node -> node, sh -> pi) while excluding /Applications/",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const start = "Sun Dec 27 23:05:00 2026";
          writeRawEntry(realStateDir, {
            version: 1,
            id: "310-1-exec-codex",
            stateDir: realStateDir,
            owner: { pid: 100, startTime: "Sun Dec 27 23:00:00 2026" },
            root: {
              pid: 310,
              startTime: start,
              pgid: 310,
              command: "/usr/bin/env node /opt/homebrew/bin/codex app-server",
              uid: 501,
            },
            ownsRootGroup: true,
            groups: [],
            descendants: [
              {
                pid: 311,
                startTime: start,
                pgid: 311,
                command: "/bin/sh /usr/local/bin/pi --mode rpc",
                uid: 501,
              },
            ],
            threadId: "thread-exec",
            shared: false,
            recordedAtMs: 1_000,
          });

          const envMap = new Map<number, ProcessEnvTags>([
            [
              320,
              {
                ownerId: "owner-test-instance",
                threadId: "thread-exec",
              },
            ],
            [
              321,
              {
                ownerId: "owner-test-instance",
                threadId: "thread-exec",
              },
            ],
          ]);

          const sim = makeSimulatedHost({
            serverPid: 900,
            envMap,
            initialTable: [
              {
                pid: 900,
                ppid: 1,
                pgid: 900,
                uid: 501,
                zombie: false,
                startTime: "Sun Dec 27 23:09:00 2026",
                command: "node server.mjs",
              },
              // Same (pid, startTime, uid) after exec() replaced /usr/bin/env with node.
              {
                pid: 310,
                ppid: 1,
                pgid: 310,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
              },
              // Same (pid, startTime, uid) after exec() and process.title = "pi" (<3 chars).
              {
                pid: 311,
                ppid: 1,
                pgid: 311,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "pi",
              },
              // Installed GUI apps carrying inherited thread env must NEVER be targeted.
              {
                pid: 320,
                ppid: 1,
                pgid: 320,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
              },
              {
                pid: 321,
                ppid: 1,
                pgid: 321,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "/Applications/Persi.app/Contents/MacOS/Persi",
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
            stateDir: realStateDir,
            host: sim.host,
            options: { graceMs: 100, confirmMs: 100, pollIntervalMs: 50 },
          });
          const result = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["thread-exec"],
          });

          expect(result.clearedEntries).toBe(1);
          expect(result.blocked).toEqual([]);
          expect([...result.stoppedPids].sort((a, b) => a - b)).toEqual([310, 311]);
          expect(sim.getTable().map((row) => row.pid)).toEqual([900, 320, 321]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "handles shared non-detached provider processes without signalling server PGID and fails closed if unconfirmed",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const start = "Sun Dec 27 23:05:00 2026";
          // Codex app-server shares the old server's PGID (ownsRootGroup: false) and serves multiple threads.
          writeRawEntry(realStateDir, {
            version: 1,
            id: "400-1-codex-shared",
            stateDir: realStateDir,
            owner: { pid: 100, startTime: "Sun Dec 27 23:00:00 2026" },
            root: {
              pid: 400,
              startTime: start,
              pgid: 900, // shares same PGID as new server
              command: "/opt/homebrew/bin/codex app-server --listen stdio://",
              uid: 501,
            },
            ownsRootGroup: false,
            groups: [],
            descendants: [],
            threadId: "thread-a",
            shared: true,
            providerInstanceId: "codex-main",
            recordedAtMs: 1_000,
          });

          const sim = makeSimulatedHost({
            serverPid: 900,
            initialTable: [
              {
                pid: 900,
                ppid: 1,
                pgid: 900,
                uid: 501,
                zombie: false,
                startTime: "Sun Dec 27 23:09:00 2026",
                command: "node server.mjs",
              },
              {
                pid: 400,
                ppid: 1,
                pgid: 900,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "/opt/homebrew/bin/codex app-server --listen stdio://",
              },
            ],
            // Simulate an unkillable survivor (ignores even SIGKILL / stuck in D-state).
            onSignal: () => {},
          });

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: sim.host,
            options: { graceMs: 100, confirmMs: 100, pollIntervalMs: 50 },
          });

          const result = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["thread-a", "thread-b", "thread-claude"],
          });

          // Must NEVER signal group 900 (server's PGID), only PID 400.
          expect(
            sim.signals.every((s) => s.target.kind === "process" && s.target.pid === 400),
          ).toBe(true);
          expect(result.blocked).toHaveLength(1);
          // Blocks all threads on codex-main, plus thread-a, plus unknown-instance callers.
          expect(result.isBlocked("thread-a", "codex-main")).toBe(true);
          expect(result.isBlocked("thread-b", "codex-main")).toBe(true);
          expect(result.isBlocked("thread-other", undefined)).toBe(true);
          // Does NOT block an unrelated provider instance on another thread.
          expect(result.isBlocked("thread-claude", "claude-default")).toBe(false);
          // Ledger file stays on disk while unconfirmed!
          expect(listEntryFiles(realStateDir)).toHaveLength(1);

          // Replacement open check fails closed while still running.
          const blockedCheck = yield* ledger.ensureClearedForThread({
            threadId: "thread-b",
            providerInstanceId: "codex-main",
          });
          expect(blockedCheck.cleared).toBe(false);

          // Once the stubborn process finally exits, ensureClearedForThread clears and deletes the file.
          sim.setTable([
            {
              pid: 900,
              ppid: 1,
              pgid: 900,
              uid: 501,
              zombie: false,
              startTime: "Sun Dec 27 23:09:00 2026",
              command: "node server.mjs",
            },
          ]);
          const clearedCheck = yield* ledger.ensureClearedForThread({
            threadId: "thread-b",
            providerInstanceId: "codex-main",
          });
          expect(clearedCheck.cleared).toBe(true);
          expect(ledger.isThreadBlocked("thread-b", "codex-main")).toBe(false);
          expect(listEntryFiles(realStateDir)).toEqual([]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "matches and stops recorded /Applications/ toolchains and app-bundled CLIs while still excluding unrecorded GUI apps",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const start = "Sun Dec 27 23:05:00 2026";
          const xcodePython =
            "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python script.py";
          const bundledCli = "/Applications/ChatGPT.app/Contents/Resources/codex --stdio";
          writeRawEntry(realStateDir, {
            version: 1,
            id: "410-1-xcode-python",
            stateDir: realStateDir,
            owner: { pid: 100, startTime: "Sun Dec 27 23:00:00 2026" },
            root: { pid: 410, startTime: start, pgid: 410, command: bundledCli, uid: 501 },
            ownsRootGroup: true,
            groups: [],
            descendants: [
              { pid: 411, startTime: start, pgid: 411, command: xcodePython, uid: 501 },
            ],
            threadId: "thread-apps-recorded",
            shared: false,
            recordedAtMs: 1_000,
          });

          const sim = makeSimulatedHost({
            serverPid: 900,
            initialTable: [
              {
                pid: 900,
                ppid: 1,
                pgid: 900,
                uid: 501,
                zombie: false,
                startTime: "Sun Dec 27 23:09:00 2026",
                command: "node server.mjs",
              },
              {
                pid: 410,
                ppid: 1,
                pgid: 410,
                uid: 501,
                zombie: false,
                startTime: start,
                command: bundledCli,
              },
              {
                pid: 411,
                ppid: 410,
                pgid: 411,
                uid: 501,
                zombie: false,
                startTime: start,
                command: xcodePython,
              },
              // Unrecorded Xcode toolchain child (e.g. xcodebuild) IS stopped.
              {
                pid: 412,
                ppid: 410,
                pgid: 412,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild test",
              },
              // Unrecorded installed GUI app child (Chrome) is NEVER stopped.
              {
                pid: 413,
                ppid: 410,
                pgid: 413,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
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
            stateDir: realStateDir,
            host: sim.host,
            options: { graceMs: 100, confirmMs: 100, pollIntervalMs: 50 },
          });
          const result = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["thread-apps-recorded"],
          });

          expect(result.clearedEntries).toBe(1);
          expect(result.blocked).toEqual([]);
          expect([...result.stoppedPids].sort((a, b) => a - b)).toEqual([410, 411, 412]);
          expect(sim.getTable().map((r) => r.pid)).toEqual([900, 413]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails closed when dead-owner entries exist and OS process table is unreadable", () =>
    Effect.gen(function* () {
      const stateDir = makeTempDir();
      try {
        const realStateDir = NodeFS.realpathSync(stateDir);
        writeRawEntry(realStateDir, {
          version: 1,
          id: "500-1-unreadable",
          stateDir: realStateDir,
          owner: { pid: 100, startTime: "Sun Dec 27 23:00:00 2026" },
          root: {
            pid: 500,
            startTime: "Sun Dec 27 23:05:00 2026",
            pgid: 500,
            command: "/opt/homebrew/bin/claude",
            uid: 501,
          },
          ownsRootGroup: true,
          groups: [],
          descendants: [],
          threadId: "thread-unreadable",
          shared: false,
          recordedAtMs: 1_000,
        });

        const sim = makeSimulatedHost({
          serverPid: 900,
          initialTable: [],
        });
        sim.setTableUnavailable(true);

        const ledger = yield* ProviderProcessLedger.make({
          stateDir: realStateDir,
          host: sim.host,
        });
        const result = yield* ledger.reapBeforeRecovery({
          recoveringThreadIds: ["thread-unreadable"],
        });

        expect(result.isBlocked("thread-unreadable")).toBe(true);
        expect(sim.signals).toEqual([]);
        expect(listEntryFiles(realStateDir)).toHaveLength(1);
      } finally {
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never touches entries owned by a live peer server or copied from another stateDir",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const start = "Sun Dec 27 23:05:00 2026";
          writeRawEntry(realStateDir, {
            version: 1,
            id: "600-1-live-peer",
            stateDir: realStateDir,
            owner: { pid: 888, startTime: "Sun Dec 27 23:00:00 2026" },
            root: { pid: 600, startTime: start, pgid: 600, command: "claude", uid: 501 },
            ownsRootGroup: true,
            groups: [],
            descendants: [],
            threadId: "thread-peer",
            shared: false,
            recordedAtMs: 1_000,
          });
          writeRawEntry(realStateDir, {
            version: 1,
            id: "601-1-copied-state",
            stateDir: "/some/other/stateDir",
            owner: { pid: 777, startTime: "Sun Dec 27 22:00:00 2026" },
            root: { pid: 601, startTime: start, pgid: 601, command: "claude", uid: 501 },
            ownsRootGroup: true,
            groups: [],
            descendants: [],
            threadId: "thread-copied",
            shared: false,
            recordedAtMs: 1_000,
          });

          const sim = makeSimulatedHost({
            serverPid: 900,
            initialTable: [
              {
                pid: 900,
                ppid: 1,
                pgid: 900,
                uid: 501,
                zombie: false,
                startTime: "Sun Dec 27 23:09:00 2026",
                command: "node server.mjs",
              },
              {
                pid: 888,
                ppid: 1,
                pgid: 888,
                uid: 501,
                zombie: false,
                startTime: "Sun Dec 27 23:00:00 2026",
                command: "node peer-server.mjs",
              },
              {
                pid: 600,
                ppid: 888,
                pgid: 600,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "claude",
              },
              {
                pid: 601,
                ppid: 1,
                pgid: 601,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "claude",
              },
            ],
            envMap: new Map([[600, { ownerId: "owner-test-instance", threadId: "thread-peer" }]]),
          });

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: sim.host,
          });
          const result = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["thread-peer", "thread-copied"],
          });

          expect(sim.signals).toEqual([]);
          expect(result.skippedLiveOwnerEntries).toBe(1);
          expect(result.blocked).toEqual([]);
          // Peer entry stays on disk, foreign stateDir entry is dropped.
          expect(listEntryFiles(realStateDir)).toEqual(["600-1-live-peer.json"]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "catches unrecorded POSIX env-tagged orphans for recovering threads while skipping PERSI_KEEP_PROCESS=1 and unrelated threads",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const start = "Sun Dec 27 23:05:00 2026";
          const sim = makeSimulatedHost({
            serverPid: 900,
            ownerId: "owner-m5",
            initialTable: [
              {
                pid: 900,
                ppid: 1,
                pgid: 900,
                uid: 501,
                zombie: false,
                startTime: "Sun Dec 27 23:09:00 2026",
                command: "node server.mjs",
              },
              {
                pid: 700,
                ppid: 1,
                pgid: 700,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "node /tmp/orphan.mjs",
              },
              {
                pid: 701,
                ppid: 1,
                pgid: 701,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "node /tmp/keep-me.mjs",
              },
              {
                pid: 702,
                ppid: 1,
                pgid: 702,
                uid: 501,
                zombie: false,
                startTime: start,
                command: "node /tmp/other-thread.mjs",
              },
            ],
            envMap: new Map([
              [700, { ownerId: "owner-m5", threadId: "thread-recover" }],
              [701, { ownerId: "owner-m5", threadId: "thread-recover", keep: true }],
              [702, { ownerId: "owner-m5", threadId: "thread-idle" }],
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
            stateDir: realStateDir,
            host: sim.host,
            options: { graceMs: 100, confirmMs: 100, pollIntervalMs: 50 },
          });
          const result = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["thread-recover"],
          });

          expect(result.stoppedPids).toEqual([700]);
          expect(result.blocked).toEqual([]);
          expect(sim.getTable().map((row) => row.pid)).toEqual([900, 701, 702]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "handles Windows (win32) FILETIME verification, child creation ordering, and PID reuse",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir();
        try {
          const realStateDir = NodeFS.realpathSync(stateDir);
          const ownerStart = "134000000000000000";
          const rootStart = "134000000010000000";
          const childStart = "134000000020000000";
          const olderUnrelatedStart = "134000000005000000";

          writeRawEntry(realStateDir, {
            version: 1,
            id: "4000-1-win",
            stateDir: realStateDir,
            owner: { pid: 1000, startTime: ownerStart },
            root: {
              pid: 4000,
              startTime: rootStart,
              pgid: null,
              command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
            },
            ownsRootGroup: false,
            groups: [],
            descendants: [],
            threadId: "thread-win",
            shared: false,
            providerInstanceId: "claude-win",
            recordedAtMs: 1_000,
          });

          const sim = makeSimulatedHost({
            platform: "win32",
            serverPid: 2000,
            initialTable: [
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
                pid: 4000,
                ppid: 1000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: rootStart,
                command: '"C:\\Program Files\\nodejs\\node.exe" claude.js',
              },
              // Legitimate child created AFTER root.
              {
                pid: 4001,
                ppid: 4000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: childStart,
                command: "cmd.exe /c npm test",
              },
              // Unrelated older process naming 4000 as parent (must NOT be killed).
              {
                pid: 4002,
                ppid: 4000,
                pgid: null,
                uid: null,
                zombie: false,
                startTime: olderUnrelatedStart,
                command: "notepad.exe",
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

          const ledger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: sim.host,
            options: { graceMs: 100, confirmMs: 100, pollIntervalMs: 50 },
          });
          const result = yield* ledger.reapBeforeRecovery({
            recoveringThreadIds: ["thread-win"],
          });

          expect(result.clearedEntries).toBe(1);
          expect(result.blocked).toEqual([]);
          expect([...result.stoppedPids].sort((a, b) => a - b)).toEqual([4000, 4001]);
          expect(sim.winKills[0]).toEqual([
            { pid: 4000, startTime: rootStart },
            { pid: 4001, startTime: childStart },
          ]);
          expect(sim.getTable().map((row) => row.pid)).toEqual([2000, 4002]);
          expect(listEntryFiles(realStateDir)).toEqual([]);
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const buildExecLauncherScript = (execPath: string, readyFile: string): string =>
  `sleep 0.25; exec ${JSON.stringify(execPath)} -e ${JSON.stringify(
    `require("node:fs").writeFileSync(${JSON.stringify(readyFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
  )}`;

const hostPlatform = HostProcessPlatform.defaultValue();
const livePosixDescribe =
  hostPlatform === "darwin" || hostPlatform === "linux" ? describe : describe.skip;

livePosixDescribe("ProviderProcessLedger live synthetic parent-loss reproduction", () => {
  it.live(
    "reproduces detached SIGTERM-ignoring provider + escaped descendant surviving SIGKILL of parent server, then stops and confirms both exited before resume",
    () =>
      Effect.gen(function* () {
        const scratchDir = makeTempDir();
        const stateDir = NodePath.join(scratchDir, "state");
        NodeFS.mkdirSync(stateDir, { recursive: true });
        const realStateDir = NodeFS.realpathSync(stateDir);
        const readyFile = NodePath.join(scratchDir, "ready.json");
        const providerHeartbeat = NodePath.join(scratchDir, "provider.ticks");
        const grandchildHeartbeat = NodePath.join(scratchDir, "grandchild.ticks");

        const trackedPids = new Set<number>();
        const killBestEffort = (pid: number) => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {}
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        };

        try {
          // 1. Spawn synthetic "old server" which spawns a detached SIGTERM-ignoring
          //    stand-in provider and an escaped detached grandchild.
          const grandchildCode = [
            `const fs = require("node:fs");`,
            `process.on("SIGTERM", () => {});`,
            `const file = ${JSON.stringify(grandchildHeartbeat)};`,
            `const tick = () => fs.appendFileSync(file, "g\\n");`,
            `tick();`,
            `setInterval(tick, 40);`,
          ].join("");

          const providerCode = [
            `const fs = require("node:fs");`,
            `const cp = require("node:child_process");`,
            `process.on("SIGTERM", () => {});`,
            `const gc = cp.spawn(process.execPath, ["-e", ${JSON.stringify(grandchildCode)}], { detached: true, stdio: "ignore" });`,
            `gc.unref();`,
            `fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ oldServerPid: Number(process.env.OLD_SERVER_PID), providerPid: process.pid, grandchildPid: gc.pid }));`,
            `const file = ${JSON.stringify(providerHeartbeat)};`,
            `const tick = () => fs.appendFileSync(file, "p\\n");`,
            `tick();`,
            `setInterval(tick, 40);`,
          ].join("");

          const oldServerCode = [
            `const cp = require("node:child_process");`,
            `const child = cp.spawn(process.execPath, ["-e", ${JSON.stringify(providerCode)}], {`,
            `  detached: true,`,
            `  stdio: "ignore",`,
            `  env: { ...process.env, OLD_SERVER_PID: String(process.pid) },`,
            `});`,
            `child.unref();`,
            `setInterval(() => {}, 1000);`,
          ].join("");

          const oldServer = NodeChildProcess.spawn(process.execPath, ["-e", oldServerCode], {
            stdio: "ignore",
          });
          if (oldServer.pid !== undefined) trackedPids.add(oldServer.pid);

          const ready = yield* Effect.promise(() =>
            waitForCondition(() => NodeFS.existsSync(readyFile), 5_000),
          );
          expect(ready).toBe(true);

          const info = JSON.parse(NodeFS.readFileSync(readyFile, "utf8")) as {
            oldServerPid: number;
            providerPid: number;
            grandchildPid: number;
          };
          trackedPids.add(info.providerPid);
          trackedPids.add(info.grandchildPid);

          // Record the live processes using real OS host observations as the "old server" would have.
          const realHost = yield* ProviderProcessLedger.makeDefaultHost;
          const oldServerLedger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: { ...realHost, serverPid: info.oldServerPid },
          });
          const handle = yield* oldServerLedger.track({
            pid: info.providerPid,
            threadId: "thread-crash-repro",
            providerInstanceId: "claude-repro",
          });
          yield* handle.updateDescendants([info.grandchildPid], [info.grandchildPid]);
          expect(listEntryFiles(realStateDir)).toHaveLength(1);

          // 2. Abruptly SIGKILL the "old server" (simulating SIGABRT/SIGKILL/OOM death).
          process.kill(info.oldServerPid, "SIGKILL");
          const oldServerDied = yield* Effect.promise(() =>
            waitForCondition(() => !isPidAlive(info.oldServerPid), 3_000),
          );
          expect(oldServerDied).toBe(true);

          // 3. Prove the fault: BOTH detached provider and escaped grandchild survive parent death
          //    and keep writing to disk!
          const pSizeBefore = NodeFS.existsSync(providerHeartbeat)
            ? NodeFS.statSync(providerHeartbeat).size
            : 0;
          const gSizeBefore = NodeFS.existsSync(grandchildHeartbeat)
            ? NodeFS.statSync(grandchildHeartbeat).size
            : 0;
          const stillWriting = yield* Effect.promise(() =>
            waitForCondition(
              () =>
                NodeFS.existsSync(providerHeartbeat) &&
                NodeFS.existsSync(grandchildHeartbeat) &&
                NodeFS.statSync(providerHeartbeat).size > pSizeBefore &&
                NodeFS.statSync(grandchildHeartbeat).size > gSizeBefore,
              2_000,
            ),
          );
          expect(stillWriting).toBe(true);
          expect(isPidAlive(info.providerPid)).toBe(true);
          expect(isPidAlive(info.grandchildPid)).toBe(true);

          // 4. Restarted server runs `reapBeforeRecovery` before resuming the thread.
          const newServerLedger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: realHost,
            options: { graceMs: 300, confirmMs: 1_500, pollIntervalMs: 50 },
          });
          const result = yield* newServerLedger.reapBeforeRecovery({
            recoveringThreadIds: ["thread-crash-repro"],
          });

          expect(result.clearedEntries).toBe(1);
          expect(result.blocked).toEqual([]);
          expect(result.isBlocked("thread-crash-repro")).toBe(false);
          expect(result.stoppedPids).toContain(info.providerPid);
          expect(result.stoppedPids).toContain(info.grandchildPid);
          expect(isPidAlive(info.providerPid)).toBe(false);
          expect(isPidAlive(info.grandchildPid)).toBe(false);
          expect(listEntryFiles(realStateDir)).toEqual([]);

          // Confirm both processes are dead (ESRCH) and their heartbeat files exist from before reap.
          expect(NodeFS.statSync(providerHeartbeat).size).toBeGreaterThan(pSizeBefore);
          expect(NodeFS.statSync(grandchildHeartbeat).size).toBeGreaterThan(gSizeBefore);
        } finally {
          for (const pid of trackedPids) killBestEffort(pid);
          NodeFS.rmSync(scratchDir, { recursive: true, force: true });
        }
      }).pipe(
        Effect.provide(
          Layer.merge(NodeServices.layer, Layer.succeed(HostProcessPlatform, hostPlatform)),
        ),
      ),
  );

  it.live(
    "matches and stops a real launcher that exec()s into another binary (/bin/sh -> node) after parent death",
    () =>
      Effect.gen(function* () {
        const scratchDir = makeTempDir();
        const stateDir = NodePath.join(scratchDir, "state");
        NodeFS.mkdirSync(stateDir, { recursive: true });
        const realStateDir = NodeFS.realpathSync(stateDir);
        const readyFile = NodePath.join(scratchDir, "exec-ready.txt");
        const trackedPids = new Set<number>();

        try {
          // Spawn a /bin/sh launcher that sleeps briefly so `track` records `/bin/sh ...`,
          // then exec()s in place into `node`, keeping the exact same PID and startTime.
          const oldServer = NodeChildProcess.spawn(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000);"],
            { stdio: "ignore" },
          );
          expect(oldServer.pid).toBeDefined();
          trackedPids.add(oldServer.pid!);

          const execScript = buildExecLauncherScript(process.execPath, readyFile);
          const launcher = NodeChildProcess.spawn("/bin/sh", ["-c", execScript], {
            detached: true,
            stdio: "ignore",
          });
          expect(launcher.pid).toBeDefined();
          trackedPids.add(launcher.pid!);

          const realHost = yield* ProviderProcessLedger.makeDefaultHost;
          const oldServerLedger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: { ...realHost, serverPid: oldServer.pid! },
          });
          yield* oldServerLedger.track({
            pid: launcher.pid!,
            threadId: "thread-live-exec",
          });
          const entryFiles = listEntryFiles(realStateDir);
          expect(entryFiles).toHaveLength(1);
          const recordedEntry = readEntryFile(realStateDir, entryFiles[0]!);
          expect(recordedEntry.root.command).toContain("/bin/sh");

          // Wait until `/bin/sh` has exec()d into `node` (same PID, new command line).
          yield* Effect.promise(() => waitForCondition(() => NodeFS.existsSync(readyFile), 5_000));
          expect(Number(NodeFS.readFileSync(readyFile, "utf8").trim())).toBe(launcher.pid);

          // Abruptly kill old server and verify recovery still matches & kills the exec'd node process.
          process.kill(oldServer.pid!, "SIGKILL");
          yield* Effect.promise(() => waitForCondition(() => !isPidAlive(oldServer.pid!), 3_000));
          expect(isPidAlive(launcher.pid!)).toBe(true);

          const newServerLedger = yield* ProviderProcessLedger.make({
            stateDir: realStateDir,
            host: realHost,
            options: { graceMs: 300, confirmMs: 1_500, pollIntervalMs: 50 },
          });
          const result = yield* newServerLedger.reapBeforeRecovery({
            recoveringThreadIds: ["thread-live-exec"],
          });

          expect(result.clearedEntries).toBe(1);
          expect(result.blocked).toEqual([]);
          expect(result.stoppedPids).toContain(launcher.pid!);
          expect(isPidAlive(launcher.pid!)).toBe(false);
          expect(listEntryFiles(realStateDir)).toEqual([]);
        } finally {
          for (const pid of trackedPids) killPidQuietly(pid);
          NodeFS.rmSync(scratchDir, { recursive: true, force: true });
        }
      }).pipe(
        Effect.provide(
          Layer.merge(NodeServices.layer, Layer.succeed(HostProcessPlatform, hostPlatform)),
        ),
      ),
  );

  it.live("normal shutdown forgets ledger entry cleanly and leaves next startup a fast no-op", () =>
    Effect.gen(function* () {
      const stateDir = makeTempDir();
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000);"],
        {
          detached: true,
          stdio: "ignore",
        },
      );
      try {
        expect(child.pid).toBeDefined();
        const host = yield* ProviderProcessLedger.makeDefaultHost;
        const ledger = yield* ProviderProcessLedger.make({ stateDir, host });
        const handle = yield* ledger.track({
          pid: child.pid!,
          threadId: "thread-normal-shutdown",
        });
        expect(listEntryFiles(stateDir)).toHaveLength(1);

        // Normal graceful stop.
        process.kill(child.pid!, "SIGTERM");
        yield* Effect.promise(() => waitForCondition(() => !isPidAlive(child.pid!), 3_000));
        yield* handle.forgetIfStopped;
        expect(listEntryFiles(stateDir)).toEqual([]);

        // Next startup recovery sees empty ledger and does nothing.
        const nextStartup = yield* ledger.reapBeforeRecovery({ recoveringThreadIds: [] });
        expect(nextStartup.inspectedEntries).toBe(0);
        expect(nextStartup.stoppedPids).toEqual([]);
        expect(nextStartup.blocked).toEqual([]);
      } finally {
        if (child.pid !== undefined) {
          killPidQuietly(child.pid);
        }
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }).pipe(
      Effect.provide(
        Layer.merge(NodeServices.layer, Layer.succeed(HostProcessPlatform, hostPlatform)),
      ),
    ),
  );
});
