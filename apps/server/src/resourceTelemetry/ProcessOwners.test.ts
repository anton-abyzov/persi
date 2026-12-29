import { fixture, type ReplayRow } from "./fixtures/readSnapshot.ts";
import { assert, describe, it } from "@effect/vitest";
import type { MachineProcessMeta, MachineProcessRow } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import {
  type AttributionContext,
  attributeProcesses,
  mergeProcessMeta,
  ProcessOwnerRegistry,
  type ProcessOwnerRoot,
  layer as processOwnerRegistryLayer,
  terminalProcessOwner,
} from "./ProcessOwners.ts";
import * as ProviderProcessSupervisor from "../process/ProviderProcessSupervisor.ts";
import type { ThreadOwnerInfo } from "./ThreadOwnerIndex.ts";

const SERVER = 100;
const ELECTRON = 50;
const T0 = 1_000_000;

const row = (
  pid: number,
  ppid: number,
  options: {
    readonly name?: string;
    readonly start?: number;
    readonly readable?: boolean;
    readonly meta?: MachineProcessMeta;
    readonly memoryBytes?: number;
  } = {},
): MachineProcessRow => ({
  pid,
  ppid,
  startTimeMs: options.start ?? T0 + pid,
  name: options.name ?? `proc-${pid}`,
  readable: options.readable ?? true,
  cpuTimeMs: 0,
  childCpuTimeMs: 0,
  memoryBytes: options.memoryBytes ?? 0,
  ...(options.meta === undefined ? {} : { meta: options.meta }),
});

const thread = (
  threadId: string,
  worktreePath: string | null,
  title = `Thread ${threadId}`,
): ThreadOwnerInfo => ({
  threadId,
  title,
  projectId: "project-1",
  worktreePath,
  working: false,
});

const persiRows = [
  row(1, 0, { name: "launchd", start: 0 }),
  row(ELECTRON, 1, { name: "Persi", start: T0 }),
  row(SERVER, ELECTRON, { name: "Persi", start: T0 }),
];

const context = (
  roots: ReadonlyArray<ProcessOwnerRoot> = [],
  threads: ReadonlyArray<ThreadOwnerInfo> = [],
): AttributionContext => ({
  roots,
  threads: new Map(threads.map((entry) => [entry.threadId, entry])),
  persi: { serverPid: SERVER, electronMainPid: ELECTRON },
});

const agentRoot = (pid: number, threadId: string, shared = false): ProcessOwnerRoot => ({
  key: `provider:${pid}`,
  pid,
  owner: { kind: "thread", threadId, role: "agent", ...(shared ? { shared: true } : {}) },
});

describe("attributeProcesses (AC-02 order)", () => {
  it("matches a Windows worktree with either separator and respects path boundaries", () => {
    const owners = attributeProcesses(
      [
        row(200, 1, { meta: { cwd: "c:/code/project/src" } }),
        row(201, 1, { meta: { cwd: "C:\\Code\\Project2" } }),
        row(202, 1, { meta: { cwd: "/unix/project\\src" } }),
      ],
      context([], [thread("win", "C:\\Code\\Project\\"), thread("posix", "/unix/project")]),
    );
    assert.strictEqual(owners.get(200)?.ownerId, "thread:win");
    assert.strictEqual(owners.get(201)?.kind, "app");
    assert.strictEqual(owners.get(202)?.kind, "app");
  });

  it("a registered root wins over the thread marker", () => {
    const owners = attributeProcesses(
      [...persiRows, row(200, SERVER, { meta: { threadId: "thread-b" } })],
      context([agentRoot(200, "thread-a")]),
    );
    assert.strictEqual(owners.get(200)?.ownerId, "thread:thread-a");
    assert.strictEqual(owners.get(200)?.rule, "registered");
    assert.strictEqual(owners.get(200)?.role, "agent");
  });

  it("the thread marker wins over the owned ancestor", () => {
    const owners = attributeProcesses(
      [...persiRows, row(200, SERVER), row(201, 200, { meta: { threadId: "thread-b" } })],
      context([agentRoot(200, "thread-a")]),
    );
    assert.strictEqual(owners.get(201)?.ownerId, "thread:thread-b");
    assert.strictEqual(owners.get(201)?.rule, "marker");
  });

  it("a zsh with no readable environment under the shared Codex app-server goes to the thread whose worktree it runs in", () => {
    const appServer = row(300, SERVER, {
      name: "codex",
      meta: { threadId: "thread-a", command: "codex app-server -c x=1" },
    });
    const zsh = row(301, 300, { name: "zsh", meta: { cwd: "/work/trees/thread-b/src" } });
    const zshChild = row(302, 301, { name: "node" });
    const outside = row(303, 300, { name: "zsh", meta: { cwd: "/tmp" } });
    const owners = attributeProcesses(
      [...persiRows, appServer, zsh, zshChild, outside],
      context(
        [],
        [thread("thread-a", "/work/trees/thread-a"), thread("thread-b", "/work/trees/thread-b")],
      ),
    );
    assert.strictEqual(owners.get(300)?.ownerId, "thread:thread-a");
    assert.strictEqual(owners.get(300)?.shared, true);
    assert.strictEqual(owners.get(301)?.ownerId, "thread:thread-b");
    assert.strictEqual(owners.get(301)?.rule, "shared-provider-cwd");
    assert.strictEqual(owners.get(302)?.ownerId, "thread:thread-b");
    // A shell outside every worktree stays with the thread that opened the server.
    assert.strictEqual(owners.get(303)?.ownerId, "thread:thread-a");
  });

  it("a worktree cwd still wins below a helper of the shared server that runs outside every worktree", () => {
    const owners = attributeProcesses(
      [
        ...persiRows,
        row(300, SERVER, { name: "codex", meta: { command: "codex app-server" } }),
        row(301, 300, { name: "codex-code-mode-host", meta: { cwd: "/tmp" } }),
        row(302, 301, { name: "zsh", meta: { cwd: "/work/trees/thread-b" } }),
        row(303, 302, { name: "swift-frontend" }),
      ],
      context(
        [agentRoot(300, "thread-a", true)],
        [thread("thread-a", "/work/trees/thread-a"), thread("thread-b", "/work/trees/thread-b")],
      ),
    );
    assert.strictEqual(owners.get(301)?.ownerId, "thread:thread-a");
    assert.strictEqual(owners.get(302)?.ownerId, "thread:thread-b");
    assert.strictEqual(owners.get(303)?.ownerId, "thread:thread-b");
  });

  it("children inherit the nearest owned ancestor, with the terminal they run in", () => {
    const owners = attributeProcesses(
      [
        ...persiRows,
        row(400, SERVER, { name: "zsh" }),
        row(401, 400, { name: "pnpm" }),
        row(402, 401, { name: "node", meta: { cwd: "/elsewhere" } }),
      ],
      context([{ key: "terminal:1", pid: 400, owner: terminalProcessOwner("thread-a", "term-1") }]),
    );
    assert.strictEqual(owners.get(400)?.role, "terminal");
    assert.strictEqual(owners.get(402)?.ownerId, "thread:thread-a");
    assert.strictEqual(owners.get(402)?.rule, "ancestor");
    assert.strictEqual(owners.get(402)?.terminalId, "term-1");
  });

  it("an orphan is placed by its worktree cwd, on a path boundary and only when one thread uses that worktree", () => {
    const owners = attributeProcesses(
      [
        ...persiRows,
        row(500, 1, { meta: { cwd: "/work/trees/a/build" } }),
        row(501, 1, { meta: { cwd: "/work/trees/a-b" } }),
        row(502, 1, { meta: { cwd: "/work/shared" } }),
      ],
      context(
        [],
        [
          thread("thread-a", "/work/trees/a/"),
          thread("thread-c", "/work/shared"),
          thread("thread-d", "/work/shared"),
        ],
      ),
    );
    assert.strictEqual(owners.get(500)?.ownerId, "thread:thread-a");
    assert.strictEqual(owners.get(500)?.rule, "cwd");
    assert.strictEqual(owners.get(501)?.kind, "app");
    assert.strictEqual(owners.get(502)?.kind, "app");
  });

  it("the server stays Persi even when it runs in a thread worktree; its other children are Persi too", () => {
    const owners = attributeProcesses(
      [
        row(1, 0, { start: 0 }),
        row(ELECTRON, 1, { start: T0 }),
        row(SERVER, ELECTRON, { start: T0, meta: { cwd: "/work/trees/a" } }),
        row(600, SERVER, { name: "cloudflared" }),
        row(601, ELECTRON, { name: "Persi Helper (Renderer)" }),
      ],
      context([], [thread("thread-a", "/work/trees/a")]),
    );
    assert.strictEqual(owners.get(SERVER)?.ownerId, "persi");
    assert.strictEqual(owners.get(SERVER)?.role, "server");
    assert.strictEqual(owners.get(ELECTRON)?.role, "window");
    assert.strictEqual(owners.get(600)?.ownerId, "persi");
    assert.strictEqual(owners.get(600)?.role, "helper");
    assert.strictEqual(owners.get(601)?.ownerId, "persi");
  });

  it("other apps group by responsible process, then outermost .app bundle, then executable; unreadable rows are system", () => {
    const owners = attributeProcesses(
      [
        ...persiRows,
        row(700, 1, {
          meta: { exePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
        }),
        row(701, 700, {
          meta: {
            exePath:
              "/Applications/Google Chrome.app/Contents/Frameworks/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)",
          },
        }),
        row(702, 700, { meta: { exePath: "/opt/host/native-host", responsiblePid: 700 } }),
        row(703, 1, { name: "rg", meta: { exePath: "/opt/homebrew/bin/rg" } }),
        row(704, 1, { name: "WindowServer", readable: false }),
      ],
      context(),
    );
    assert.strictEqual(owners.get(700)?.ownerId, "app:Google Chrome");
    assert.strictEqual(owners.get(700)?.label, "Google Chrome");
    assert.strictEqual(owners.get(701)?.ownerId, "app:Google Chrome");
    assert.strictEqual(owners.get(702)?.ownerId, "app:Google Chrome");
    assert.strictEqual(owners.get(703)?.ownerId, "app:rg");
    assert.strictEqual(owners.get(704)?.ownerId, "system");
  });

  it("a marker for a thread not in the index still forms a thread owner, named by its id", () => {
    const owners = attributeProcesses(
      [...persiRows, row(800, SERVER, { meta: { threadId: "thread:other-project:1" } })],
      context(),
    );
    assert.strictEqual(owners.get(800)?.ownerId, "thread:thread:other-project:1");
    assert.strictEqual(owners.get(800)?.label, "thread:other-project:1");
    assert.strictEqual(owners.get(800)?.role, "agent");
  });

  it("a panel terminal (no real thread) belongs to Persi", () => {
    const owners = attributeProcesses(
      [...persiRows, row(900, SERVER)],
      context([{ key: "t", pid: 900, owner: terminalProcessOwner("machine-terminal", "term-1") }]),
    );
    assert.strictEqual(owners.get(900)?.ownerId, "persi");
    assert.strictEqual(owners.get(900)?.terminalId, "term-1");
  });
});

describe("Persi as the responsible process", () => {
  it("an agent job reparented to launchd stays Persi's, not an app named Persi", () => {
    const owners = attributeProcesses(
      [
        ...persiRows,
        row(950, 1, {
          name: "node",
          meta: { exePath: "/usr/local/bin/node", responsiblePid: ELECTRON },
        }),
      ],
      context(),
    );
    assert.strictEqual(owners.get(950)?.ownerId, "persi");
  });
});

// 2005: each extra Persi account is a second app process whose tree carries its home marker.
describe("other Persi accounts on this computer", () => {
  const APP = "/Applications/Persi.app/Contents/MacOS/Persi";
  // The hub's window starts account b's window; b's server starts an agent, whose dev server
  // outlives it and is reparented to launchd with the hub named responsible.
  const accountTree = [
    row(1, 0, { name: "launchd", start: 0 }),
    row(ELECTRON, 1, { name: "Persi", start: T0, meta: { exePath: APP } }),
    row(SERVER, ELECTRON, { name: "Persi", start: T0, meta: { exePath: APP } }),
    row(210, SERVER, { meta: { threadId: "main-thread" } }),
    row(211, 1, { meta: { threadId: "main-thread", responsiblePid: ELECTRON } }),
    row(400, ELECTRON, { meta: { exePath: APP, homeId: "b" } }),
    row(410, 400, { meta: { exePath: APP, homeId: "b" } }),
    row(420, 410, { meta: { threadId: "b-thread", homeId: "b" } }),
    row(421, 1, { meta: { threadId: "b-thread", homeId: "b", responsiblePid: ELECTRON } }),
    row(422, 420, { name: "esbuild" }),
    // A helper of b's window that lost its marker: the hub is still named responsible for it.
    row(430, 400, { name: "Persi Helper", meta: { responsiblePid: ELECTRON } }),
    row(431, 1, { name: "orphan", meta: { responsiblePid: ELECTRON } }),
  ];

  it("the main account puts account b's whole tree on one Persi owner and keeps its own", () => {
    const owners = attributeProcesses(accountTree, {
      ...context(),
      accountLabels: new Map([["b", "Work"]]),
    });
    for (const pid of [400, 410, 420, 421, 422, 430]) {
      assert.strictEqual(owners.get(pid)?.ownerId, "account:b", `pid ${pid}`);
      assert.strictEqual(owners.get(pid)?.kind, "persi");
    }
    assert.strictEqual(owners.get(400)?.label, "Persi · Work");
    assert.strictEqual(owners.get(210)?.ownerId, "thread:main-thread");
    assert.strictEqual(owners.get(211)?.ownerId, "thread:main-thread");
    assert.strictEqual(owners.get(SERVER)?.ownerId, "persi");
    assert.strictEqual(owners.get(431)?.ownerId, "persi");
  });

  it("account b puts the main account's window, server and agents on the main account", () => {
    const owners = attributeProcesses(accountTree, {
      roots: [],
      threads: new Map(),
      persi: { serverPid: 410, electronMainPid: 400 },
      accountId: "b",
    });
    for (const pid of [ELECTRON, SERVER, 210, 211, 431]) {
      assert.strictEqual(owners.get(pid)?.ownerId, "account:main", `pid ${pid}`);
    }
    assert.strictEqual(owners.get(420)?.ownerId, "thread:b-thread");
    assert.strictEqual(owners.get(422)?.ownerId, "thread:b-thread");
    assert.strictEqual(owners.get(410)?.ownerId, "persi");
    assert.strictEqual(owners.get(430)?.ownerId, "persi");
  });

  it("account b keeps its own helpers whose marker was unreadable", () => {
    // Windows: Electron helpers run the app's executable; the parent is the only clue left.
    const owners = attributeProcesses(
      [
        ...accountTree,
        row(440, 400, { name: "Persi.exe", meta: { exePath: APP } }),
        row(441, 440, { name: "Persi.exe", meta: { exePath: APP } }),
        row(450, ELECTRON, { name: "Persi.exe", meta: { exePath: APP } }),
      ],
      {
        roots: [],
        threads: new Map(),
        persi: { serverPid: 410, electronMainPid: 400 },
        accountId: "b",
      },
    );
    for (const pid of [440, 441]) {
      assert.strictEqual(owners.get(pid)?.ownerId, "persi", `pid ${pid}`);
    }
    assert.strictEqual(owners.get(450)?.ownerId, "account:main");
    assert.strictEqual(owners.get(ELECTRON)?.ownerId, "account:main");
  });

  it("account b puts the installed service's server and its helpers on the main account", () => {
    const RUNTIME = "/Users/me/.specwithcode/runtime/node";
    const serviceTree = [
      row(1, 0, { name: "launchd", start: 0 }),
      row(600, 1, { name: "node", start: T0, meta: { exePath: RUNTIME } }),
      row(610, 600, { name: "resource-monitor", start: T0 + 10 }),
      row(620, 600, { name: "mcp-server", start: T0 + 20 }),
      // A later process that reused a pid the record names.
      row(700, 1, { name: "node", start: T0 + 60_000, meta: { exePath: RUNTIME } }),
      row(400, 1, { meta: { exePath: APP, homeId: "b" } }),
      row(410, 400, { meta: { exePath: APP, homeId: "b" } }),
    ];
    const owners = attributeProcesses(serviceTree, {
      roots: [],
      threads: new Map(),
      persi: { serverPid: 410, electronMainPid: 400 },
      accountId: "b",
      otherServers: [
        { pid: 600, accountId: "main", startedAtMs: T0 + 500 },
        { pid: 700, accountId: "main", startedAtMs: T0 + 500 },
      ],
    });
    for (const pid of [600, 610, 620]) {
      assert.strictEqual(owners.get(pid)?.ownerId, "account:main", `pid ${pid}`);
    }
    assert.notStrictEqual(owners.get(700)?.ownerId, "account:main");
    assert.strictEqual(owners.get(410)?.ownerId, "persi");
  });
});

describe("provider runtimes", () => {
  it.effect("records the runtime's thread until its reservation closes, on every platform", () =>
    Effect.gen(function* () {
      const registry = yield* ProcessOwnerRegistry;
      const supervisor = yield* ProviderProcessSupervisor.make({
        platform: "win32",
        serverPid: SERVER,
        readTable: Effect.succeed(undefined),
        signal: () => undefined,
        setNice: () => undefined,
      });
      const scope = yield* Scope.make();
      const supervise = yield* supervisor.reserve.pipe(Scope.provide(scope));
      yield* supervise(1300, { threadId: "thread-a", shared: true });
      const roots = yield* registry.roots;
      assert.deepStrictEqual(
        roots.map((root) => [root.pid, root.owner]),
        [[1300, { kind: "thread", threadId: "thread-a", role: "agent", shared: true }]],
      );
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(yield* registry.roots, []);
    }).pipe(Effect.provide(processOwnerRegistryLayer)),
  );
});

describe("pid reuse", () => {
  it("a child does not inherit from a parent that started after it", () => {
    const owners = attributeProcesses(
      [
        ...persiRows,
        // 1000 exited and its pid went to a new agent; 1001 was its child and is now an orphan
        // whose ppid was never updated in this torn sample.
        row(1000, SERVER, { start: T0 + 5_000 }),
        row(1001, 1000, { start: T0 + 1_000, name: "leftover" }),
      ],
      context([agentRoot(1000, "thread-a")]),
    );
    assert.strictEqual(owners.get(1000)?.ownerId, "thread:thread-a");
    assert.strictEqual(owners.get(1001)?.ownerId, "app:leftover");
  });

  it.effect(
    "a root does not match a process that started after it was registered, and reconcile drops it",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0 + 10_000);
        const registry = yield* ProcessOwnerRegistry;
        yield* registry.registerRoot({ pid: 1100, owner: terminalProcessOwner("thread-a", "t1") });
        yield* registry.registerRoot({ pid: 1101, owner: terminalProcessOwner("thread-a", "t2") });
        const reused = row(1100, SERVER, { start: T0 + 20_000 });
        const original = row(1101, SERVER, { start: T0 + 9_990 });
        const owners = attributeProcesses(
          [...persiRows, reused, original],
          context(yield* registry.roots),
        );
        assert.strictEqual(owners.get(1100)?.ownerId, "persi");
        assert.strictEqual(owners.get(1101)?.ownerId, "thread:thread-a");

        yield* registry.reconcile(
          new Map([
            [reused.pid, reused],
            [original.pid, original],
          ]),
          T0 + 20_000,
        );
        const roots = yield* registry.roots;
        assert.deepStrictEqual(
          roots.map((root) => [root.pid, root.startTimeMs]),
          [[1101, T0 + 9_990]],
        );
      }).pipe(Effect.provide(processOwnerRegistryLayer)),
  );

  it.effect(
    "preview roots are replaced as a set and win over a registered root for the same pid",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0 + 10_000);
        const registry = yield* ProcessOwnerRegistry;
        yield* registry.registerRoot({
          pid: 1200,
          owner: { kind: "persi", role: "preview-browser" },
        });
        yield* registry.setPreviewRoots([
          { pid: 1200, owner: { kind: "thread", threadId: "thread-a", role: "preview-browser" } },
        ]);
        const first = attributeProcesses(
          [...persiRows, row(1200, SERVER), row(1201, 1200, { name: "gpu" })],
          context(yield* registry.roots),
        );
        assert.strictEqual(first.get(1201)?.ownerId, "thread:thread-a");
        assert.strictEqual(first.get(1201)?.role, "preview-browser");
        yield* registry.setPreviewRoots([]);
        const second = attributeProcesses(
          [...persiRows, row(1200, SERVER)],
          context(yield* registry.roots),
        );
        assert.strictEqual(second.get(1200)?.ownerId, "persi");
      }).pipe(Effect.provide(processOwnerRegistryLayer)),
  );
});

describe("mergeProcessMeta", () => {
  it("reuses unchanged rows and forgets metadata when the process exits or its PID is reused", () => {
    const first = row(10, 1, { start: T0, meta: { threadId: "first" } });
    const cache = mergeProcessMeta(new Map(), [first]);
    const idle = mergeProcessMeta(cache, [row(10, 1, { start: T0 })]);
    assert.strictEqual(idle.get(10), first);
    const busy = mergeProcessMeta(idle, [{ ...row(10, 1, { start: T0 }), cpuTimeMs: 55 }]);
    assert.strictEqual(busy.get(10)?.cpuTimeMs, 55);
    assert.strictEqual(busy.get(10)?.meta?.threadId, "first");
    assert.strictEqual(idle.get(10)?.cpuTimeMs, first.cpuTimeMs);
    const replacement = row(10, 1, { start: T0 + 100 });
    assert.strictEqual(mergeProcessMeta(busy, [replacement]).get(10)?.meta, undefined);
    assert.strictEqual(mergeProcessMeta(busy, []).size, 0);
  });
});

/** A sampled row as the sidecar would send it; `ps` gave no uid or CPU time. */
const fromReplay = ([pid, ppid, startTimeMs, , memoryBytes, exeOrName, command]: ReplayRow) => {
  const exePath = exeOrName.startsWith("/") ? exeOrName : undefined;
  return row(pid, ppid, {
    start: startTimeMs,
    name: exePath === undefined ? exeOrName : (exePath.split("/").pop() ?? exeOrName),
    meta: {
      ...(exePath === undefined ? {} : { exePath }),
      ...(command === null ? {} : { command }),
    },
    memoryBytes,
  });
};

describe("December 17 replay (AC-03)", () => {
  const rows = fixture.processes.map(fromReplay);
  const startOf = (pid: number) => rows.find((entry) => entry.pid === pid)!.startTimeMs;
  const owners = attributeProcesses(rows, {
    roots: [
      // The preview tab registry of that minute: the shared browser held only that thread's tab.
      {
        key: "preview:15933",
        pid: 15933,
        startTimeMs: startOf(15933),
        owner: { kind: "thread", threadId: "thread-preview", role: "preview-browser" },
      },
      {
        key: "provider:14991",
        pid: 14991,
        startTimeMs: startOf(14991),
        owner: { kind: "thread", threadId: "thread-claude", role: "agent" },
      },
    ],
    threads: new Map([
      ["thread-preview", thread("thread-preview", null, "Preview thread")],
      ["thread-claude", thread("thread-claude", null, "Claude thread")],
    ]),
    persi: fixture.persi,
  });
  const ownerOf = (pid: number) => owners.get(pid)?.ownerId;

  it("puts the preview browser, its GPU process and renderer on the thread whose tab it held", () => {
    for (const pid of [15933, 15934, 15936])
      assert.strictEqual(ownerOf(pid), "thread:thread-preview");
    assert.strictEqual(owners.get(15934)?.role, "preview-browser");
  });

  it("puts the vite build and both Swift compiles on the thread rooted at PID 14991", () => {
    const swift = rows.filter((entry) => entry.name === "swift-frontend").map((entry) => entry.pid);
    assert.strictEqual(swift.length, 2);
    for (const pid of [22605, ...swift]) assert.strictEqual(ownerOf(pid), "thread:thread-claude");
  });

  it("puts the server, window, helpers and sidecar on Persi", () => {
    for (const pid of [7509, 7474, 7476, 7477, 8449, 15653, 7529, 14799]) {
      assert.strictEqual(ownerOf(pid), "persi", `pid ${pid}`);
    }
    assert.strictEqual(owners.get(7509)?.role, "server");
    assert.strictEqual(owners.get(7474)?.role, "window");
    assert.strictEqual(owners.get(7529)?.role, "monitor");
  });

  it("forms one Google Chrome owner from its 39 processes", () => {
    const chrome = rows.filter((entry) => entry.meta?.exePath?.includes("/Google Chrome.app/"));
    assert.strictEqual(chrome.length, 39);
    for (const entry of chrome) assert.strictEqual(ownerOf(entry.pid), "app:Google Chrome");
    const chromeOwned = [...owners.values()].filter(
      (owner) => owner.ownerId === "app:Google Chrome",
    );
    assert.strictEqual(chromeOwned.length, 39);
  });
});
