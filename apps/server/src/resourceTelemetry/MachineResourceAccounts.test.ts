// @effect-diagnostics nodeBuiltinImport:off -- a temporary home on disk for the account list.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import type { MachineResourceOwner } from "@specweave-studio/contracts";
import { accountHome, accountListPath } from "@specweave-studio/shared/accountHomes";

import {
  accountBreakdown,
  accountLabels,
  readComputerAccounts,
  readOtherAccountServers,
} from "./MachineResourceAccounts.ts";

const owner = (
  id: string,
  kind: MachineResourceOwner["kind"],
  cpuCores: number,
  memoryBytes: number,
  accountId?: string,
): MachineResourceOwner => ({
  id,
  kind,
  label: id,
  cpuCores,
  memoryBytes,
  processCount: 1,
  flags: [],
  actions: [],
  ...(accountId === undefined ? {} : { accountId }),
});

const accounts = [
  { id: "main", name: "Ada", email: "ada@example.com" },
  { id: "b", name: null, email: "work@example.com" },
];

describe("CPU and memory by account (2005 AC-10)", () => {
  it("adds up to the machine's totals, with other users' estimates inside what was unread", () => {
    const rows = accountBreakdown({
      owners: [
        owner("thread:t", "thread", 1, 1_000),
        owner("persi", "persi", 0.5, 500),
        owner("account:main", "persi", 2, 2_000, "main"),
        owner("app:Chrome", "app", 1, 3_000),
        // The unread part: other users, root and the kernel.
        owner("system", "system", 1, 4_000),
      ],
      totalCores: 5.5,
      totalMemoryBytes: 10_500,
      accountId: "b",
      accounts,
      rows: [
        { pid: 10, readable: true, uid: 501 },
        { pid: 20, readable: false, uid: 502 },
        { pid: 21, readable: false, uid: 502 },
        { pid: 30, readable: false, uid: 0 },
      ],
      otherUsers: new Map([
        // ps says more than the sample left unread: the estimate is cut to fit.
        [20, { uid: 502, user: "grace", cpuPercent: 150, residentBytes: 3_000 }],
        [21, { uid: 502, user: "grace", cpuPercent: 50, residentBytes: 2_000 }],
        [30, { uid: 0, user: "root", cpuPercent: 80, residentBytes: 9_000 }],
      ]),
      platform: "darwin",
    });
    expect(rows).toEqual([
      {
        accountId: "main",
        name: "Ada",
        cpuCores: 2,
        memoryBytes: 2_000,
      },
      {
        accountId: "b",
        email: "work@example.com",
        current: true,
        cpuCores: 1.5,
        memoryBytes: 1_500,
      },
      { uid: 502, name: "grace", estimate: true, cpuCores: 1, memoryBytes: 4_000 },
      { cpuCores: 1, memoryBytes: 3_000 },
    ]);
  });

  it("never sends another account's address to this account's devices", () => {
    const rows = accountBreakdown({
      owners: [
        owner("account:b", "persi", 1, 1_000, "b"),
        owner("account:gone", "persi", 1, 1, "gone"),
      ],
      totalCores: 2,
      totalMemoryBytes: 2_000,
      accountId: "main",
      accounts,
      rows: [],
      platform: "darwin",
    });
    expect(JSON.stringify(rows)).not.toContain("work@example.com");
    expect(rows?.find((row) => row.accountId === "main")?.email).toBe("ada@example.com");
    expect(rows?.find((row) => row.accountId === "gone")?.removed).toBe(true);
    expect(rows?.find((row) => row.accountId === "b")?.removed).toBeUndefined();
    expect([...accountLabels(accounts)]).toEqual([["main", "Ada"]]);
  });

  it("stays away for one account and no other user", () => {
    expect(
      accountBreakdown({
        owners: [owner("persi", "persi", 1, 1_000), owner("system", "system", 1, 1_000)],
        totalCores: 2,
        totalMemoryBytes: 2_000,
        accountId: "main",
        accounts: [accounts[0]!],
        rows: [],
        platform: "darwin",
      }),
    ).toBeUndefined();
  });

  it("shows no row for a removed account or an unfinished add without processes", () => {
    const input = {
      owners: [owner("persi", "persi", 1, 1_000), owner("system", "system", 1, 1_000)],
      totalCores: 2,
      totalMemoryBytes: 2_000,
      accountId: "main",
      accounts: [
        accounts[0]!,
        { id: "e6", name: null, email: null, adding: true as const },
        { id: "e2", name: "Bo", email: null, removed: true as const },
      ],
      rows: [],
      platform: "darwin" as const,
    };
    expect(accountBreakdown(input)).toBeUndefined();
    const rows = accountBreakdown({
      ...input,
      owners: [...input.owners, owner("account:e2", "persi", 0.5, 500, "e2")],
    });
    expect(rows?.find((row) => row.accountId === "e2")).toMatchObject({ removed: true });
    expect(rows?.some((row) => row.accountId === "e6")).toBe(false);
  });

  it("gives no row to an idle user left with nothing once fitted into what was unread", () => {
    // Linux resident sizes add up past the used memory: nothing is left unread.
    expect(
      accountBreakdown({
        owners: [owner("persi", "persi", 1, 2_000), owner("system", "system", 0, 0)],
        totalCores: 2,
        totalMemoryBytes: 2_000,
        accountId: "main",
        accounts: [accounts[0]!],
        rows: [{ pid: 20, readable: false, uid: 1001 }],
        otherUsers: new Map([
          [20, { uid: 1001, user: "grace", cpuPercent: 0, residentBytes: 5_000_000 }],
        ]),
        platform: "linux",
      }),
    ).toBeUndefined();
  });
});

describe("the account list a home reads", () => {
  const temps: Array<string> = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
  });

  it("finds the app's list from an extra account's home and from the installed service's", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-accounts-"));
    temps.push(root);
    NodeFS.mkdirSync(NodePath.dirname(accountListPath(root)), { recursive: true });
    NodeFS.writeFileSync(
      accountListPath(root),
      JSON.stringify({ entries: accounts.map(({ id, ...profile }) => ({ id, profile })) }),
    );
    const extra = await readComputerAccounts(accountHome(root, "b"));
    expect(extra.map((entry) => entry.id)).toEqual(["main", "b"]);
    // The main account served by the background service lives in `<root>/<identity>`.
    const service = NodePath.join(root, "identity-a");
    expect(await readComputerAccounts(service)).toEqual([]);
    NodeFS.mkdirSync(service);
    NodeFS.writeFileSync(NodePath.join(service, "installation.json"), "{}");
    expect(await readComputerAccounts(service)).toEqual(extra);
  });

  it("finds the installed service's server from an extra account's home only", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-accounts-"));
    temps.push(root);
    const service = NodePath.join(root, "identity-a");
    NodeFS.mkdirSync(NodePath.join(service, "userdata"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(service, "installation.json"), "{}");
    const startedAt = "2026-12-23T10:00:00.000Z";
    NodeFS.writeFileSync(
      NodePath.join(service, "userdata", "server-runtime.json"),
      JSON.stringify({ version: 1, pid: 4321, port: 1, origin: "x", startedAt }),
    );
    expect(await readOtherAccountServers(accountHome(root, "b"))).toEqual([
      { pid: 4321, accountId: "main", startedAtMs: Date.parse(startedAt) },
    ]);
    expect(await readOtherAccountServers(service)).toEqual([]);
    // A record caught mid-write names no server, and the read goes on.
    NodeFS.writeFileSync(NodePath.join(service, "userdata", "server-runtime.json"), '{"pid": 4');
    expect(await readOtherAccountServers(accountHome(root, "b"))).toEqual([]);
  });
});
