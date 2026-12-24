import { describe, expect, it } from "vite-plus/test";

import {
  DATABASE_OWNER_FILE,
  othersMayStart,
  waitForAccountServerGone,
} from "./accountServerChecks.ts";

const runtime = (accountHomes?: number) => ({
  pid: 11,
  port: 4100,
  origin: "http://127.0.0.1:4100",
  serviceManaged: false,
  ...(accountHomes === undefined ? {} : { accountHomes }),
});

function home(files: Record<string, string>, alive: ReadonlySet<number>, portTaken = true) {
  const slept: number[] = [];
  return {
    files,
    slept,
    deps: {
      stateDir: "/home/userdata",
      join: (...parts: ReadonlyArray<string>) => parts.join("/"),
      readFile: async (path: string) => files[path.slice("/home/userdata/".length)] ?? null,
      isProcessAlive: (pid: number) => alive.has(pid),
      portInUse: async () => portTaken,
      sleep: async (ms: number) => void slept.push(ms),
      limitMs: 1_000,
      stepMs: 200,
    },
  };
}

describe("waitForAccountServerGone", () => {
  it("waits for a server that stopped serving but still closes its database", async () => {
    // The runtime record is gone; the owner record names a process that still runs.
    const { deps, files, slept } = home(
      { [DATABASE_OWNER_FILE]: '{"version":1,"pid":12,"startedAt":"x"}' },
      new Set([12]),
    );
    deps.sleep = async (ms) => {
      slept.push(ms);
      if (slept.length === 2) delete files[DATABASE_OWNER_FILE];
    };
    await waitForAccountServerGone(deps);
    expect(slept).toEqual([200, 200]);
  });

  it("lets a start go past an owner record whose process never goes", async () => {
    // After a crash the pid can belong to another program for good; the server checks again.
    const { deps, slept } = home(
      { [DATABASE_OWNER_FILE]: '{"version":1,"pid":12,"startedAt":"x"}' },
      new Set([12]),
    );
    await waitForAccountServerGone(deps);
    expect(slept).toHaveLength(5);
  });

  it("does not wait on an owner record written before this computer started", async () => {
    // A crash, then a restart: the old pid now belongs to some other program.
    const owner = (startedAt: string) => ({
      [DATABASE_OWNER_FILE]: JSON.stringify({ version: 1, pid: 12, startedAt }),
    });
    const before = home(owner("2026-12-20T10:00:00.000Z"), new Set([12]));
    await waitForAccountServerGone({
      ...before.deps,
      bootedAtMs: Date.parse("2026-12-23T08:00:00.000Z"),
    });
    expect(before.slept).toEqual([]);
    // Written since: the server may still close its database.
    const since = home(owner("2026-12-23T09:00:00.000Z"), new Set([12]));
    await waitForAccountServerGone({
      ...since.deps,
      bootedAtMs: Date.parse("2026-12-23T08:00:00.000Z"),
    });
    expect(since.slept).toHaveLength(5);
  });

  it("refuses while the earlier server still serves, and ignores records of dead processes", async () => {
    const serving = home({ "server-runtime.json": JSON.stringify(runtime(1)) }, new Set([11]));
    await expect(waitForAccountServerGone(serving.deps)).rejects.toThrow("still runs");
    const dead = home(
      {
        "server-runtime.json": JSON.stringify(runtime(1)),
        [DATABASE_OWNER_FILE]: '{"version":1,"pid":12,"startedAt":"x"}',
      },
      new Set(),
    );
    await waitForAccountServerGone(dead.deps);
    expect(dead.slept).toEqual([]);
  });
});

describe("othersMayStart", () => {
  const never = new Promise<void>(() => undefined);

  it("says no until startup knows the main account's server", async () => {
    // A service that restarts or has no receipt cannot be told from an older one yet.
    expect(
      await othersMayStart({ serverKnown: never, waitMs: 1, attachedRuntime: async () => null }),
    ).toBe(false);
    expect(
      await othersMayStart({
        serverKnown: Promise.resolve(),
        waitMs: 1,
        attachedRuntime: async () => null,
      }),
    ).toBe(true);
  });

  it("follows the attached server's record", async () => {
    for (const [accountHomes, allowed] of [
      [undefined, false],
      [1, true],
    ] as const) {
      expect(
        await othersMayStart({
          serverKnown: never,
          waitMs: 1,
          attachedRuntime: async () => runtime(accountHomes),
        }),
      ).toBe(allowed);
    }
  });
});
