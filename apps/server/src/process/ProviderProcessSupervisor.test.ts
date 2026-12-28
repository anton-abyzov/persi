// @effect-diagnostics nodeBuiltinImport:off - reads the real nice value of a process it started.
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe } from "vite-plus/test";
import * as TestClock from "effect/testing/TestClock";

import {
  PROVIDER_NICE,
  type ProviderProcessHost,
  type ProviderProcessSupervisorShape,
  make,
  makeHost,
} from "./ProviderProcessSupervisor.ts";
import * as ProviderProcessLedger from "./ProviderProcessLedger.ts";
import type { ProcessRow, ReapTarget } from "./providerDescendants.ts";

const row = (pid: number, ppid: number, pgid: number, nice = 0): ProcessRow => ({
  pid,
  ppid,
  pgid,
  nice,
  startedAt: `t${pid}`,
});

const host = [row(1, 0, 1), row(90, 1, 90), row(100, 90, 90), row(400, 1, 400)];

// A fake process table: SIGTERM ends every target except the ones named stubborn.
const makeFakeHost = (platform: NodeJS.Platform = "darwin") => {
  const state = {
    table: [...host] as Array<ProcessRow>,
    readable: true,
    stubborn: new Set<number>(),
    signals: [] as Array<[string, NodeJS.Signals]>,
    niced: [] as Array<[number, number]>,
  };
  const name = (target: ReapTarget) =>
    target.kind === "group" ? `group ${target.pgid}` : `pid ${target.pid}`;
  const fake: ProviderProcessHost = {
    platform,
    serverPid: 100,
    readTable: Effect.sync(() => (state.readable ? [...state.table] : undefined)),
    signal: (target, signal) => {
      state.signals.push([name(target), signal]);
      state.table = state.table.filter((process) => {
        const hit =
          target.kind === "group" ? process.pgid === target.pgid : process.pid === target.pid;
        return !hit || (signal === "SIGTERM" && state.stubborn.has(process.pid));
      });
    },
    setNice: (pid, nice) => {
      state.niced.push([pid, nice]);
    },
  };
  return { state, fake };
};

const startRuntime = Effect.fnUntraced(function* (
  supervisor: ProviderProcessSupervisorShape,
  pid: number,
) {
  const runtimeScope = yield* Scope.make();
  const supervise = yield* supervisor.reserve.pipe(
    Effect.provideService(Scope.Scope, runtimeScope),
  );
  yield* supervise(pid);
  return runtimeScope;
});

const closeRuntime = Effect.fnUntraced(function* (runtimeScope: Scope.Closeable) {
  const closing = yield* Scope.close(runtimeScope, Exit.void).pipe(Effect.forkChild);
  yield* TestClock.adjust("2 seconds");
  yield* Fiber.join(closing);
});

it.effect("lowers the provider and reaps the tool groups it left on teardown", () =>
  Effect.gen(function* () {
    const { state, fake } = makeFakeHost();
    const supervisor = yield* make(fake, { sampleInterval: "1 second", grace: "2 seconds" });
    // Copilot 200 (own group) runs shell tool 300 in a fresh group, which backgrounds python 301.
    state.table.push(
      row(200, 100, 200),
      row(201, 200, 200),
      row(300, 201, 300),
      row(301, 300, 300),
    );
    const runtimeScope = yield* startRuntime(supervisor, 200);
    assert.deepEqual(state.niced, [[200, PROVIDER_NICE]]);

    yield* TestClock.adjust("1 second");
    // Forked before the provider was lowered: lowered when first seen.
    assert.deepEqual(
      state.niced.map(([pid]) => pid),
      [200, 201, 300, 301],
    );

    // The provider's own teardown ended it; the shell exited and python escaped to launchd.
    state.table = [...host, row(301, 1, 300), row(302, 301, 300)];
    state.stubborn.add(302);
    yield* closeRuntime(runtimeScope);
    assert.deepEqual(state.signals, [
      ["group 300", "SIGTERM"],
      ["group 300", "SIGKILL"],
    ]);
    assert.deepEqual(state.table, host);
  }).pipe(Effect.scoped),
);

it.effect("signals nothing when the provider started nothing that is still running", () =>
  Effect.gen(function* () {
    const { state, fake } = makeFakeHost();
    const supervisor = yield* make(fake, { sampleInterval: "1 second" });
    state.table.push(row(200, 100, 200));
    const runtimeScope = yield* startRuntime(supervisor, 200);
    yield* TestClock.adjust("1 second");
    state.table = [...host];
    yield* closeRuntime(runtimeScope);
    assert.deepEqual(state.signals, []);
  }).pipe(Effect.scoped),
);

it.effect("does nothing when the process table cannot be read or the host is unsupported", () =>
  Effect.gen(function* () {
    const unreadable = makeFakeHost();
    const supervisor = yield* make(unreadable.fake, { sampleInterval: "1 second" });
    unreadable.state.table.push(row(200, 100, 200), row(300, 200, 300));
    const runtimeScope = yield* startRuntime(supervisor, 200);
    yield* TestClock.adjust("1 second");
    unreadable.state.readable = false;
    yield* closeRuntime(runtimeScope);
    assert.deepEqual(unreadable.state.signals, []);

    const windows = makeFakeHost("win32");
    const unsupported = yield* make(windows.fake);
    windows.state.table.push(row(200, 100, 200), row(300, 200, 300));
    yield* closeRuntime(yield* startRuntime(unsupported, 200));
    assert.deepEqual(windows.state.signals, []);
    assert.deepEqual(windows.state.niced, []);
  }).pipe(Effect.scoped),
);

it.effect("never supervises this server, pid 1 or a missing pid", () =>
  Effect.gen(function* () {
    const { state, fake } = makeFakeHost();
    const supervisor = yield* make(fake);
    for (const pid of [100, 1, 0]) yield* closeRuntime(yield* startRuntime(supervisor, pid));
    const runtimeScope = yield* Scope.make();
    const supervise = yield* supervisor.reserve.pipe(
      Effect.provideService(Scope.Scope, runtimeScope),
    );
    yield* supervise(undefined);
    yield* closeRuntime(runtimeScope);
    assert.deepEqual(state.niced, []);
    assert.deepEqual(state.signals, []);
  }).pipe(Effect.scoped),
);

it.effect(
  "persists tracked spawns, updates descendants, and forgets on close (POSIX and Windows)",
  () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      const fakeLedger: ProviderProcessLedger.ProviderProcessLedgerShape = {
        track: (input) =>
          Effect.sync(() => {
            events.push(
              `track:${input.pid}:${input.threadId ?? ""}:${input.providerInstanceId ?? ""}:${input.shared === true}`,
            );
            return {
              updateDescendants: (pids, groups) =>
                Effect.sync(() => {
                  events.push(
                    `update:${input.pid}:pids=${[...pids].sort((a, b) => a - b).join(",")}:groups=${[...groups].sort((a, b) => a - b).join(",")}`,
                  );
                }),
              refreshDescendants: (table) =>
                Effect.sync(() => {
                  events.push(`refresh:${input.pid}:rows=${table?.length ?? "none"}`);
                }),
              forgetIfStopped: Effect.sync(() => {
                events.push(`forget:${input.pid}`);
              }),
            };
          }),
        readProcessTable: Effect.sync(() => {
          events.push("readTable");
          return [];
        }),
        reapBeforeRecovery: () =>
          Effect.succeed({
            inspectedEntries: 0,
            clearedEntries: 0,
            skippedLiveOwnerEntries: 0,
            stoppedPids: [],
            stoppedThreadIds: [],
            blocked: [],
            isBlocked: () => false,
            blockedReasonFor: () => undefined,
          }),
        isThreadBlocked: () => false,
        ensureClearedForThread: () => Effect.succeed({ cleared: true }),
      };

      // POSIX path: tracks root, updates descendants on sample, forgets on close.
      const posix = makeFakeHost("darwin");
      posix.state.table.push(row(200, 100, 200), row(201, 200, 201));
      const posixSupervisor = yield* make(posix.fake, {
        sampleInterval: "1 second",
        grace: "1 second",
      });
      const posixScope = yield* Scope.make();
      const supervisePosix = yield* posixSupervisor.reserve.pipe(
        Effect.provideService(Scope.Scope, posixScope),
        Effect.provideService(ProviderProcessLedger.ProviderProcessLedger, fakeLedger),
      );
      yield* supervisePosix(200, { threadId: "t-1", providerInstanceId: "claude-default" });
      yield* TestClock.adjust("1 second");
      posix.state.table = [...host];
      yield* closeRuntime(posixScope);

      // Windows path (recordingOnly): tracks multiple providers, shares ONE readProcessTable per tick, and forgets on close.
      const win = makeFakeHost("win32");
      const winSupervisor = yield* make(win.fake, { sampleInterval: "1 second" });
      const winScope = yield* Scope.make();
      const superviseWin = yield* winSupervisor.reserve.pipe(
        Effect.provideService(Scope.Scope, winScope),
        Effect.provideService(ProviderProcessLedger.ProviderProcessLedger, fakeLedger),
      );
      yield* superviseWin(300, {
        threadId: "t-win",
        shared: true,
        providerInstanceId: "codex-main",
      });
      yield* superviseWin(301, { threadId: "t-win-2" });
      yield* TestClock.adjust("1 second");
      yield* Scope.close(winScope, Exit.void);

      assert.include(events, "track:200:t-1:claude-default:false");
      assert.isTrue(events.some((e) => e.startsWith("update:200:pids=200,201:groups=200,201")));
      assert.include(events, "forget:200");
      assert.include(events, "track:300:t-win:codex-main:true");
      assert.include(events, "track:301:t-win-2::false");
      const readTableCount = events.filter((e) => e === "readTable").length;
      const refresh300Count = events.filter((e) => e === "refresh:300:rows=0").length;
      const refresh301Count = events.filter((e) => e === "refresh:301:rows=0").length;
      assert.isAbove(readTableCount, 0);
      // Shared table read: 1 readProcessTable per tick across both active Windows providers (not 2 per tick).
      assert.equal(readTableCount, refresh300Count);
      assert.equal(refresh300Count, refresh301Count);
      assert.include(events, "forget:300");
      assert.include(events, "forget:301");
    }).pipe(Effect.scoped),
);

it.effect(
  "registers cleanup finalizer before durable ledger tracking finishes so an interrupt still reaps",
  () =>
    Effect.gen(function* () {
      const trackStarted = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const hangingLedger: ProviderProcessLedger.ProviderProcessLedgerShape = {
        track: () =>
          Deferred.succeed(trackStarted, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as({
              updateDescendants: () => Effect.void,
              refreshDescendants: () => Effect.void,
              forgetIfStopped: Effect.void,
            }),
          ),
        readProcessTable: Effect.succeed(undefined),
        reapBeforeRecovery: () =>
          Effect.succeed({
            inspectedEntries: 0,
            clearedEntries: 0,
            skippedLiveOwnerEntries: 0,
            stoppedPids: [],
            stoppedThreadIds: [],
            blocked: [],
            isBlocked: () => false,
            blockedReasonFor: () => undefined,
          }),
        isThreadBlocked: () => false,
        ensureClearedForThread: () => Effect.succeed({ cleared: true }),
      };

      const { state, fake } = makeFakeHost("darwin");
      state.table.push(row(200, 100, 200), row(201, 200, 200));
      const supervisor = yield* make(fake, { sampleInterval: "1 second", grace: "1 second" });
      const runtimeScope = yield* Scope.make();
      const supervise = yield* supervisor.reserve.pipe(
        Effect.provideService(Scope.Scope, runtimeScope),
        Effect.provideService(ProviderProcessLedger.ProviderProcessLedger, hangingLedger),
      );

      const fiber = yield* supervise(200, { threadId: "t-interrupt" }).pipe(Effect.forkChild);
      yield* Deferred.await(trackStarted);
      yield* Fiber.interrupt(fiber);

      // Closing the scope must still reap the runtime's descendants even though track was interrupted.
      yield* closeRuntime(runtimeScope);
      assert.deepEqual(state.signals, [["pid 201", "SIGTERM"]]);
      assert.deepEqual(state.table, [...host, row(200, 100, 200)]);
    }).pipe(Effect.scoped),
);

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A provider that starts a tool in a process group of its own, then dies: the tool is
// reparented to launchd (init) and only the ledger still ties it to the provider.
const PROVIDER_WITH_ESCAPING_TOOL = [
  "const { spawn } = require('node:child_process');",
  "const tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });",
  "tool.unref();",
  "process.stdout.write(String(tool.pid) + '\\n');",
  "setInterval(() => {}, 1000);",
].join("\n");

describe.skipIf(HostProcessPlatform.defaultValue() === "win32")("on this host", () => {
  it.live("reaps a real tool group that outlived its provider, and only that", () =>
    Effect.gen(function* () {
      const host = yield* makeHost;
      const supervisor = yield* make(host, { sampleInterval: "100 millis", grace: "500 millis" });
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const runtimeScope = yield* Scope.make();
      const supervise = yield* supervisor.reserve.pipe(
        Effect.provideService(Scope.Scope, runtimeScope),
      );
      const provider = yield* spawner
        .spawn(ChildProcess.make(process.execPath, ["-e", PROVIDER_WITH_ESCAPING_TOOL]))
        .pipe(Effect.provideService(Scope.Scope, runtimeScope));
      const providerPid = Number(provider.pid);
      yield* supervise(providerPid);
      const toolPid = Number(
        yield* provider.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        ),
      );
      try {
        // A few samples while the provider is alive record the tool and its group.
        yield* Effect.sleep("600 millis");
        assert.isTrue(isAlive(toolPid));
        assert.equal(NodeOS.getPriority(providerPid), PROVIDER_NICE);
        process.kill(providerPid, "SIGKILL");
        yield* Effect.sleep("200 millis");
        assert.isTrue(isAlive(toolPid));

        yield* Scope.close(runtimeScope, Exit.void);
        for (let attempt = 0; attempt < 30 && isAlive(toolPid); attempt += 1) {
          yield* Effect.sleep("100 millis");
        }
        assert.isFalse(isAlive(toolPid));
        assert.isTrue(isAlive(process.pid));
      } finally {
        if (isAlive(toolPid)) process.kill(toolPid, "SIGKILL");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
