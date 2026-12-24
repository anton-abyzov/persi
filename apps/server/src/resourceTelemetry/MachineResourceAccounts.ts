// @effect-diagnostics nodeBuiltinImport:off -- one small read of the desktop app's account list.
/**
 * CPU and memory by account on this computer (2005 AC-10): each Persi account's home, other OS
 * users by name, and the rest. Every home computes the same table from the same sample, so the
 * page of any account shows it alike. The rows add up to the machine's totals.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  MachineProcessRow,
  MachineResourceAccountRow,
  MachineResourceOwner,
} from "@specweave-studio/contracts";
import {
  type AccountListItem,
  accountListPath,
  accountOfHome,
  MAIN_ACCOUNT_ID,
  readAccountList,
} from "@specweave-studio/shared/accountHomes";

import { accountsOnComputer, serviceHomesIn } from "../accountHome.ts";
import type { OtherAccountServer } from "./ProcessOwners.ts";

/** The app's list of accounts on this computer. No list gives an empty one. */
export const readComputerAccounts = (baseDir: string): Promise<ReadonlyArray<AccountListItem>> =>
  NodeFSP.readFile(accountListPath(accountsOnComputer(baseDir).root), "utf8").then(
    readAccountList,
    () => [],
  );

/**
 * The main account's server, seen from an extra account's home: its pid from the runtime record
 * in the root home (a server the app started) and in each installed service's home. Its
 * processes carry no marker, and the service's runtime is not the app's executable, so this is
 * how an extra account's page knows them. Empty in the main account's home.
 */
export async function readOtherAccountServers(
  baseDir: string,
): Promise<ReadonlyArray<OtherAccountServer>> {
  const { id, root } = accountOfHome(baseDir);
  if (id === MAIN_ACCOUNT_ID) return [];
  const homes = [root, ...serviceHomesIn(root)];
  const servers = await Promise.all(
    homes.map((home) =>
      NodeFSP.readFile(NodePath.join(home, "userdata", "server-runtime.json"), "utf8").then(
        (json): ReadonlyArray<OtherAccountServer> => {
          let record: { readonly pid?: unknown; readonly startedAt?: unknown };
          try {
            // A record caught mid-write, or left empty by a crash, names no server.
            record = (JSON.parse(json) ?? {}) as typeof record;
          } catch {
            return [];
          }
          const startedAtMs =
            typeof record.startedAt === "string" ? Date.parse(record.startedAt) : Number.NaN;
          return typeof record.pid === "number" &&
            Number.isInteger(record.pid) &&
            record.pid > 1 &&
            Number.isFinite(startedAtMs)
            ? [{ pid: record.pid, accountId: MAIN_ACCOUNT_ID, startedAtMs }]
            : [];
        },
        () => [],
      ),
    ),
  );
  return servers.flat();
}

/**
 * The name another account's owner shows. Names only: frames travel to this account's other
 * devices, and another account's address must not.
 */
export function accountLabels(
  accounts: ReadonlyArray<AccountListItem>,
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const entry of accounts) {
    const label = entry.name?.trim();
    if (label) labels.set(entry.id, label);
  }
  return labels;
}

/** One line of `ps`, for a process the sample could not read. */
export interface OtherUserReading {
  readonly uid: number;
  readonly user: string;
  /** ps %CPU: 100 is one core. */
  readonly cpuPercent: number;
  readonly residentBytes: number;
}

/** A person's account, not root, a daemon's account or nobody. */
export function isPersonUid(uid: number, platform: NodeJS.Platform): boolean {
  if (uid === 65_534 || uid >= 4_294_967_294) return false;
  if (platform === "darwin") return uid >= 501;
  if (platform === "linux") return uid >= 1_000;
  return false;
}

export interface AccountBreakdownInput {
  readonly owners: ReadonlyArray<MachineResourceOwner>;
  readonly totalCores: number;
  readonly totalMemoryBytes: number;
  /** This home's account. */
  readonly accountId: string;
  /** The desktop app's list; empty when there is none. */
  readonly accounts: ReadonlyArray<AccountListItem>;
  readonly rows: ReadonlyArray<Pick<MachineProcessRow, "pid" | "readable" | "uid">>;
  /** The last `ps` reading by pid, when one is attached. */
  readonly otherUsers?: ReadonlyMap<number, OtherUserReading>;
  readonly platform: NodeJS.Platform;
}

/** Half the last digit the page shows (0.00 cores, 0.0 GB): below it a row reads as zero. */
const MIN_SHOWN_CORES = 0.005;
const MIN_SHOWN_BYTES = 0.05 * 1024 ** 3;

interface Part {
  readonly row: Omit<MachineResourceAccountRow, "cpuCores" | "memoryBytes">;
  cpuCores: number;
  memoryBytes: number;
}

/**
 * Undefined unless the computer has two or more Persi accounts or another OS user is busy, so a
 * person with one account sees no change. Other users' figures are `ps` estimates, fitted inside
 * the part the sample could not read; whatever no row claims is the rest.
 */
export function accountBreakdown(
  input: AccountBreakdownInput,
): ReadonlyArray<MachineResourceAccountRow> | undefined {
  const accounts = new Map<string, Part>();
  const accountPart = (accountId: string) => {
    let part = accounts.get(accountId);
    if (part === undefined) {
      const listed = input.accounts.find((entry) => entry.id === accountId);
      const current = accountId === input.accountId;
      part = {
        row: {
          accountId,
          ...(listed?.name ? { name: listed.name } : {}),
          // Only this account's own address: another account's must not reach this one's devices.
          ...(current && listed?.email ? { email: listed.email } : {}),
          ...(current ? { current: true } : {}),
          ...((listed === undefined || listed.removed) && !current ? { removed: true } : {}),
        },
        cpuCores: 0,
        memoryBytes: 0,
      };
      accounts.set(accountId, part);
    }
    return part;
  };
  // Main first, then the list's order: the same rows in the same order on every account's page.
  // A removed account or an unfinished "Add account" gets a row only while it has processes.
  for (const entry of input.accounts
    .filter((each) => !each.removed && !each.adding)
    .toSorted(
      (left, right) => Number(right.id === MAIN_ACCOUNT_ID) - Number(left.id === MAIN_ACCOUNT_ID),
    )) {
    accountPart(entry.id);
  }
  accountPart(input.accountId);

  let unreadCores = 0;
  let unreadMemory = 0;
  for (const owner of input.owners) {
    const accountId =
      owner.accountId ??
      (owner.kind === "thread" || owner.kind === "persi" ? input.accountId : undefined);
    if (accountId !== undefined) {
      const part = accountPart(accountId);
      part.cpuCores += owner.cpuCores;
      part.memoryBytes += owner.memoryBytes;
    } else if (owner.kind === "system") {
      unreadCores += owner.cpuCores;
      unreadMemory += owner.memoryBytes;
    }
  }

  const users = new Map<number, Part>();
  if (input.otherUsers !== undefined && input.otherUsers.size > 0) {
    const ownUids = new Set<number>();
    for (const row of input.rows) if (row.readable && row.uid !== undefined) ownUids.add(row.uid);
    for (const row of input.rows) {
      if (row.readable) continue;
      const reading = input.otherUsers.get(row.pid);
      if (reading === undefined || ownUids.has(reading.uid)) continue;
      if (!isPersonUid(reading.uid, input.platform)) continue;
      let part = users.get(reading.uid);
      if (part === undefined) {
        part = {
          row: { uid: reading.uid, name: reading.user, estimate: true },
          cpuCores: 0,
          memoryBytes: 0,
        };
        users.set(reading.uid, part);
      }
      part.cpuCores += Math.max(0, reading.cpuPercent / 100);
      part.memoryBytes += Math.max(0, reading.residentBytes);
    }
  }
  // Estimates can only take what the sample could not read. A user left with nothing after
  // that gets no row: on Linux summed RSS often passes the used memory, leaving none unread.
  const estimates = [...users.values()];
  scaleInto(estimates, unreadCores, "cpuCores");
  scaleInto(estimates, unreadMemory, "memoryBytes");
  const userParts = estimates.filter(
    (part) => part.cpuCores >= MIN_SHOWN_CORES || part.memoryBytes >= MIN_SHOWN_BYTES,
  );
  if (accounts.size < 2 && userParts.length === 0) return undefined;

  const parts = [...accounts.values(), ...userParts.toSorted(byCpuThenMemory)];
  scaleInto(parts, input.totalCores, "cpuCores");
  scaleInto(parts, input.totalMemoryBytes, "memoryBytes");

  const rows: Array<MachineResourceAccountRow> = parts.map((part) => ({
    ...part.row,
    cpuCores: part.cpuCores,
    memoryBytes: Math.floor(part.memoryBytes),
  }));
  const claimedCores = rows.reduce((sum, row) => sum + row.cpuCores, 0);
  const claimedMemory = rows.reduce((sum, row) => sum + row.memoryBytes, 0);
  rows.push({
    cpuCores: Math.max(0, input.totalCores - claimedCores),
    memoryBytes: Math.max(0, Math.floor(input.totalMemoryBytes) - claimedMemory),
  });
  return rows;
}

function scaleInto(parts: ReadonlyArray<Part>, limit: number, field: "cpuCores" | "memoryBytes") {
  const sum = parts.reduce((total, part) => total + part[field], 0);
  if (sum <= limit || sum <= 0) return;
  const factor = Math.max(0, limit) / sum;
  for (const part of parts) part[field] *= factor;
}

const byCpuThenMemory = (left: Part, right: Part) =>
  right.cpuCores - left.cpuCores || right.memoryBytes - left.memoryBytes;
