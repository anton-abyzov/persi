// @effect-diagnostics nodeBuiltinImport:off globalDate:off - spawns a real orphan to list.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { applyProcessOwner, PROCESS_OWNER_ENV, processOwnerId } from "../processOwner.ts";
import { specweaveAgentEnvironment } from "../provider/RuntimeInstructions.ts";
import {
  IDLE_GRACE_MS,
  type Leftover,
  type ListedProcess,
  listProcesses,
  MIN_AGE_MS,
  parseElapsed,
  parsePs,
  readThreadState,
  selectLeftovers,
  stopLeftover,
  sweep,
  threadStateOf,
} from "./LeftoverProcesses.ts";

const UID = 501;
const THREAD = "thread:delegated-task:abc";
const OWNER = "0123456789abcdef";
const OLD = MIN_AGE_MS + 60_000;

const proc = (overrides: Partial<ListedProcess>): ListedProcess => ({
  pid: 100,
  ppid: 1,
  uid: UID,
  ageMs: OLD,
  started: "Wed Dec 9 15:32:00 2026",
  command: "/bin/bash /Users/me/.specwithcode/m4/scratch/stress.sh",
  threadId: THREAD,
  keep: false,
  ownerId: OWNER,
  ...overrides,
});

const select = (
  processes: ReadonlyArray<ListedProcess>,
  state: "active" | "recent" | "finished" | "unknown" = "finished",
  ownPids: ReadonlyArray<number> = [],
) =>
  selectLeftovers({
    processes,
    uid: UID,
    ownPids: new Set(ownPids),
    threadState: new Map([[THREAD, state]]),
    ownerId: OWNER,
  });

describe("parsing ps", () => {
  it("reads elapsed times", () => {
    assert.equal(parseElapsed("05:07"), 307_000);
    assert.equal(parseElapsed("17:54:54"), (17 * 3600 + 54 * 60 + 54) * 1000);
    assert.equal(parseElapsed("05-22:42:37"), ((5 * 24 + 22) * 3600 + 42 * 60 + 37) * 1000);
    assert.equal(parseElapsed("soon"), null);
  });

  it("takes the thread id from the environment and keeps it out of the command", () => {
    const rows = parsePs(
      "60232     1   501    17:54:54 Wed Dec  9 15:32:00 2026 /bin/bash stress.sh stress.on\n" +
        "  590     1     0 05-22:42:37 Thu Dec  4 10:45:00 2026 /usr/sbin/coreaudiod\n",
      (pid) =>
        pid === 60232
          ? "TOKEN=secret\0SPECWEAVE_STUDIO_THREAD_ID=thread:x\0PERSI_KEEP_PROCESS=1"
          : undefined,
    );
    assert.equal(rows.length, 2);
    assert.deepStrictEqual(rows[0], {
      pid: 60232,
      ppid: 1,
      uid: 501,
      ageMs: (17 * 3600 + 54 * 60 + 54) * 1000,
      started: "Wed Dec 9 15:32:00 2026",
      command: "/bin/bash stress.sh stress.on",
      threadId: "thread:x",
      keep: true,
    });
    assert.equal(rows[1]!.threadId, undefined);
  });

  it("does not attribute Linux processes from assignments inside other values", () => {
    const note = "NOTE=x SPECWEAVE_STUDIO_THREAD_ID=fake PERSI_KEEP_PROCESS=1\0";
    const rows = parsePs(
      "42 1 501 17:54:54 Wed Dec  9 15:32:00 2026 node\n" +
        "43 1 501 17:54:54 Wed Dec  9 15:32:00 2026 node",
      (pid) => (pid === 42 ? note : note + "SPECWEAVE_STUDIO_THREAD_ID=real\0"),
    );
    assert.deepStrictEqual(
      rows.map((row) => [row.threadId, row.keep]),
      [
        [undefined, false],
        ["real", false],
      ],
    );
  });

  it.effect("uses C locale and attributes macOS rows only after matching full argv", () =>
    Effect.gen(function* () {
      const command = "node " + "x".repeat(200) + " SPECWEAVE_STUDIO_THREAD_ID=fake";
      const rows = yield* listProcesses("darwin", (args, env) => {
        assert.equal(env.LC_ALL, "C");
        return Effect.succeed(
          args.includes("-E")
            ? `42 ${command} A=1\n43 ${command} SPECWEAVE_STUDIO_THREAD_ID=real PERSI_KEEP_PROCESS=1\n44 changed SPECWEAVE_STUDIO_THREAD_ID=fake`
            : [42, 43, 44]
                .map((pid) => `${pid} 1 501 17:54:54 Wed Dec  9 15:32:00 2026 ${command}`)
                .join("\n"),
        );
      });
      assert.deepStrictEqual(
        rows?.map((row) => row.threadId),
        [undefined, "real", undefined],
      );
      assert.equal(rows?.[1]?.keep, true);
    }),
  );
});

describe("choosing leftovers", () => {
  it("stops an orphan of a finished thread with everything under it", () => {
    const root = proc({ pid: 60232 });
    const loop = proc({ pid: 60245, ppid: 60232, threadId: THREAD });
    const unrelated = proc({ pid: 7, ppid: 2, threadId: undefined });
    const [leftover, ...rest] = select([root, loop, unrelated]);
    assert.equal(rest.length, 0);
    assert.deepStrictEqual(
      leftover!.tree.map((entry) => entry.pid),
      [60232, 60245],
    );
  });

  it("leaves the orphans of a thread this copy does not know", () => {
    assert.equal(select([proc({})], "unknown").length, 0);
  });

  it("keeps processes the rules protect", () => {
    assert.equal(select([proc({})], "active").length, 0);
    assert.equal(select([proc({})], "recent").length, 0);
    assert.equal(select([proc({ threadId: undefined })]).length, 0);
    assert.equal(select([proc({ keep: true })]).length, 0);
    assert.equal(select([proc({ ppid: 4321 })]).length, 0);
    assert.equal(select([proc({ uid: 0 })]).length, 0);
    assert.equal(select([proc({ ageMs: MIN_AGE_MS - 1 })]).length, 0);
    assert.equal(select([proc({ pid: 74758 })], "finished", [74758]).length, 0);
    assert.equal(
      select([proc({ command: "/Applications/Persi.app/Contents/MacOS/Persi" })]).length,
      0,
    );
  });

  it("prunes protected branches without losing eligible siblings", () => {
    for (const protection of [
      { command: "/Applications/Persi.app/Contents/MacOS/Persi" },
      { command: "/System/Library/helper" },
      { threadId: undefined },
      { threadId: "active" },
      { threadId: "recent" },
      { threadId: "unresolved" },
      { uid: 0 },
      { keep: true },
      { ownerId: "another-copy" },
      { ownerId: undefined },
    ]) {
      const [leftover] = selectLeftovers({
        processes: [
          proc({}),
          proc({ pid: 101, ppid: 100, ...protection }),
          proc({ pid: 102, ppid: 101 }),
          proc({ pid: 103, ppid: 100 }),
        ],
        uid: UID,
        ownPids: new Set(),
        threadState: new Map([
          [THREAD, "finished"],
          ["active", "active"],
          ["recent", "recent"],
        ]),
        ownerId: OWNER,
      });
      assert.deepStrictEqual(
        leftover!.tree.map((entry) => entry.pid),
        [100, 103],
      );
    }
  });

  it("protects the server's launcher chain and everything below it", () => {
    const chain = [proc({}), ...[101, 102, 103, 104].map((pid) => proc({ pid, ppid: pid - 1 }))];
    assert.deepStrictEqual(select(chain, "finished", [102, 103]), []);
  });

  it("stops only what its own data folder started, even for a thread both copies hold", () => {
    const processes = [
      proc({ pid: 100, ownerId: undefined }),
      proc({ pid: 200, ownerId: "copy-a" }),
      proc({ pid: 300, ownerId: "copy-b" }),
    ];
    const stoppedBy = (ownerId: string) =>
      selectLeftovers({
        processes,
        uid: UID,
        ownPids: new Set(),
        threadState: new Map([[THREAD, "finished"]]),
        ownerId,
      }).map(({ root }) => root.pid);
    assert.deepStrictEqual(stoppedBy("copy-a"), [200]);
    assert.deepStrictEqual(stoppedBy("copy-b"), [300]);
  });

  it("reads the owner from the environment", () => {
    const [row] = parsePs(
      "60232     1   501    17:54:54 Wed Dec  9 15:32:00 2026 /bin/bash stress.sh\n",
      () => `SPECWEAVE_STUDIO_THREAD_ID=thread:x\0${PROCESS_OWNER_ENV}=${OWNER}`,
    );
    assert.equal(row?.ownerId, OWNER);
  });

  it("leaves a kept child out of its parent's tree", () => {
    const [leftover] = select([proc({}), proc({ pid: 101, ppid: 100, keep: true })]);
    assert.deepStrictEqual(
      leftover!.tree.map((entry) => entry.pid),
      [100],
    );
  });
});

describe("thread state", () => {
  const now = Date.UTC(2026, 11, 10, 12);
  const at = (ms: number) => DateTime.makeUnsafe(ms);
  const shell = {
    archivedAt: null,
    deletedAt: null,
    activeRunId: null,
    latestRunCompletedAt: at(now - IDLE_GRACE_MS),
  };

  it("finishes a thread idle past the grace period, archived or deleted", () => {
    assert.equal(threadStateOf(shell, now), "finished");
    assert.equal(threadStateOf({ ...shell, archivedAt: at(now) }, now), "finished");
    assert.equal(threadStateOf({ ...shell, deletedAt: at(now) }, now), "finished");
    assert.equal(threadStateOf(null, now), "unknown");
  });

  it("keeps a running or recently active thread", () => {
    assert.equal(
      threadStateOf({ ...shell, archivedAt: at(now), activeRunId: "run:1" }, now),
      "active",
    );
    assert.equal(threadStateOf({ ...shell, activeRunId: "run:1" }, now), "active");
    assert.equal(
      threadStateOf({ ...shell, latestRunCompletedAt: at(now - IDLE_GRACE_MS + 1) }, now),
      "recent",
    );
  });
});

describe("reading a thread's state", () => {
  type Threads = Parameters<typeof readThreadState>[0];
  const noShell = (records: Effect.Effect<unknown, string>) =>
    ({
      getThreadShell: () => Effect.succeed(null),
      getThreadRecords: () => records,
    }) as unknown as Threads;

  it.effect("tells a deleted thread from one this copy never had", () =>
    Effect.gen(function* () {
      const record = (deletedAt: DateTime.Utc | null) =>
        noShell(Effect.succeed({ thread: { deletedAt } }));
      const deleted = record(DateTime.makeUnsafe(0));
      assert.equal(yield* readThreadState(deleted, THREAD), "finished");
      assert.equal(yield* readThreadState(record(null), THREAD), "unknown");
      assert.equal(yield* readThreadState(noShell(Effect.fail("not found")), THREAD), "unknown");
    }),
  );
});

describe("sweep", () => {
  it.effect("stops nothing when the process list cannot be read", () =>
    Effect.gen(function* () {
      let stopped = 0;
      const result = yield* sweep({
        list: () => Effect.succeed(null),
        threadState: () => Effect.succeed("finished"),
        stop: () => Effect.sync(() => void stopped++),
        uid: UID,
        ownPids: new Set(),
        ownerId: OWNER,
      });
      assert.equal(result.length, 0);
      assert.equal(stopped, 0);
    }),
  );

  it.effect("rechecks queued orphans after waiting for a previous stop", () =>
    Effect.gen(function* () {
      const asked: string[] = [];
      const stopped: number[] = [];
      yield* sweep({
        list: () =>
          Effect.succeed([
            proc({ pid: 10 }),
            proc({ pid: 20 }),
            proc({ pid: 30, threadId: "thread:resumes" }),
            proc({ pid: 3, threadId: "thread:busy" }),
          ]),
        threadState: (threadId) =>
          Effect.sync(() => {
            asked.push(threadId);
            if (threadId === "thread:resumes") return stopped.length ? "active" : "finished";
            return threadId === THREAD ? "finished" : "active";
          }),
        stop: (leftover) => Effect.sync(() => void stopped.push(leftover.root.pid)),
        uid: UID,
        ownPids: new Set(),
        ownerId: OWNER,
      });
      assert.deepStrictEqual(asked, [
        THREAD,
        "thread:resumes",
        "thread:busy",
        THREAD,
        "thread:resumes",
      ]);
      assert.deepStrictEqual(stopped, [10, 20]);
    }),
  );

  it.effect("withholds escalation when a thread resumes or its process becomes protected", () =>
    Effect.gen(function* () {
      const root = proc({});
      for (const change of [
        { keep: true },
        { command: "/System/helper" },
        { threadId: undefined },
        { ownerId: undefined },
        { ownerId: "another-copy" },
        {},
      ]) {
        const sent: string[] = [];
        yield* stopLeftover(
          { root, tree: [root] },
          () => Effect.succeed([{ ...root, ...change }]),
          {
            signal: (_, name) => void sent.push(name),
            wait: Effect.void,
            threadState: () => Effect.succeed(Object.keys(change).length ? "finished" : "active"),
          },
        );
        assert.deepStrictEqual(sent, ["SIGTERM"]);
      }
    }),
  );

  it.effect("terms the tree, then kills only members that are still the same process", () =>
    Effect.gen(function* () {
      const sent: string[] = [];
      const root = proc({ pid: 10 });
      const child = proc({ pid: 11, ppid: 10 });
      const reused = proc({ pid: 12, ppid: 10 });
      yield* stopLeftover(
        { root, tree: [root, child, reused] },
        () => Effect.succeed([child, { ...reused, started: "Thu Dec 10 12:00:00 2026" }]),
        { signal: (pid, name) => void sent.push(`${name}:${pid}`), wait: Effect.void },
      );
      assert.deepStrictEqual(sent, ["SIGTERM:10", "SIGTERM:11", "SIGTERM:12", "SIGKILL:11"]);
    }),
  );
});

const HOST = HostProcessPlatform.defaultValue();

describe("listing this machine's processes", () => {
  it.live.skipIf(HOST !== "darwin" && HOST !== "linux")(
    "reads an orphan's thread id without putting its environment in the command",
    () =>
      Effect.gen(function* () {
        const child = NodeChildProcess.spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          {
            detached: true,
            stdio: "ignore",
            env: { ...process.env, SPECWEAVE_STUDIO_THREAD_ID: "thread:leftover-test" },
          },
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => child.kill("SIGKILL")));
        yield* Effect.promise(() => new Promise((resolve) => child.once("spawn", resolve)));
        const listed = (yield* listProcesses(HOST))?.find((entry) => entry.pid === child.pid);
        assert.equal(listed?.threadId, "thread:leftover-test");
        assert.notInclude(listed!.command, "SPECWEAVE_STUDIO_THREAD_ID");
      }).pipe(Effect.scoped),
  );
});

describe("two copies with separate data on one computer", () => {
  // Real processes started here. The list each sweep sees holds only their pids, so nothing
  // else on this machine can be signalled; only their age and parent are made up.
  it.live.skipIf(HOST !== "darwin" && HOST !== "linux")(
    "each stops its own leftover and leaves the other's and an unowned one running",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi two copies "));
        const children = new Map<string, NodeChildProcess.ChildProcess>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const child of children.values()) child.kill("SIGKILL");
            NodeFS.rmSync(root, { recursive: true, force: true });
          }),
        );
        const dataFolder = (name: string) => {
          const path = NodePath.join(root, name, "userdata");
          NodeFS.mkdirSync(path, { recursive: true });
          return path;
        };
        const copyA = dataFolder("a");
        const copyB = dataFolder("b");
        const start = (name: string, stateDir: string | null, threadId: string) =>
          Effect.promise(async () => {
            // As at server start: a copy opened from the other's agent shell inherits its owner.
            const env: NodeJS.ProcessEnv = { ...process.env, [PROCESS_OWNER_ENV]: "inherited" };
            if (stateDir === null) delete env[PROCESS_OWNER_ENV];
            else applyProcessOwner(stateDir, env);
            const agent = specweaveAgentEnvironment({ threadId, tool: "claude" });
            const child = NodeChildProcess.spawn(
              process.execPath,
              ["-e", "setInterval(() => {}, 1000)"],
              {
                detached: true,
                stdio: "ignore",
                env:
                  stateDir === null
                    ? { ...env, SPECWEAVE_STUDIO_THREAD_ID: threadId }
                    : { ...env, ...agent },
              },
            );
            children.set(name, child);
            await new Promise((resolve) => child.once("spawn", resolve));
          });
        yield* start("a-live", copyA, "thread:a-live");
        yield* start("a-finished", copyA, "thread:a-finished");
        yield* start("a-shared", copyA, "thread:shared");
        yield* start("b-finished", copyB, "thread:b-finished");
        yield* start("b-shared", copyB, "thread:shared");
        yield* start("b-unknown", copyB, "thread:nobody-knows");
        yield* start("unowned", null, "thread:shared");

        const list = () =>
          listProcesses(HOST).pipe(
            Effect.map(
              (rows) =>
                rows?.flatMap((row) =>
                  [...children.values()].some((child) => child.pid === row.pid)
                    ? [{ ...row, ppid: 1, ageMs: OLD }]
                    : [],
                ) ?? null,
            ),
          );
        const exited = (leftover: Leftover) =>
          Effect.promise(() =>
            Promise.all(
              leftover.tree.map(({ pid }) => {
                const child = [...children.values()].find((entry) => entry.pid === pid)!;
                return child.exitCode === null && child.signalCode === null
                  ? new Promise((resolve) => child.once("exit", resolve))
                  : null;
              }),
            ),
          );
        const runSweep = (stateDir: string, finished: ReadonlyArray<string>) => {
          const threadState = (threadId: string) =>
            Effect.succeed(
              finished.includes(threadId) ? ("finished" as const) : ("unknown" as const),
            );
          return sweep({
            list,
            threadState,
            stop: (leftover) =>
              stopLeftover(leftover, list, { threadState, wait: exited(leftover) }),
            uid: process.getuid!(),
            ownPids: new Set([process.pid, process.ppid]),
            ownerId: processOwnerId(stateDir),
          });
        };
        const running = () =>
          [...children]
            .filter(([, child]) => child.exitCode === null && child.signalCode === null)
            .map(([name]) => name);

        assert.equal((yield* list())?.length, 7);
        // Both copies hold "thread:shared", as after copying a database. It is finished only in B.
        yield* runSweep(copyB, ["thread:b-finished", "thread:shared"]);
        assert.deepStrictEqual(running(), [
          "a-live",
          "a-finished",
          "a-shared",
          "b-unknown",
          "unowned",
        ]);
        yield* runSweep(copyA, ["thread:a-finished"]);
        assert.deepStrictEqual(running(), ["a-live", "a-shared", "b-unknown", "unowned"]);
      }).pipe(Effect.scoped),
  );
});
