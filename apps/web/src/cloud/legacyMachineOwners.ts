import { LEGACY_MACHINE_OWNERS_KEY } from "../connection/accountNamespace";
import { readConnectSessionRecord } from "./connectSessionRecord";

/**
 * What is left of 1434's record of who saved each machine (2005, AC-09). The
 * planner that dropped machines on a switch is gone: each account now has data
 * of its own. The record still says, once, who owned today's data and which
 * machines another account saved there, so the upgrade can finish what a
 * switch on the 1434 build left owed (finding 14) and then delete it.
 */
interface LegacyOwners {
  readonly lastAccount: string | null;
  readonly machines: Readonly<Record<string, string>>;
}

/** Saved while signed out, or before 1434 recorded owners: the bound account's, as 1434 counted them. */
const NOT_ANOTHER_ACCOUNT = new Set(["", "?"]);

type StorageLike = Pick<Storage, "getItem" | "removeItem">;

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readLegacyMachineOwners(
  store: StorageLike | null = storage(),
): LegacyOwners | null {
  try {
    const value = JSON.parse(store?.getItem(LEGACY_MACHINE_OWNERS_KEY) ?? "null") as Record<
      string,
      unknown
    > | null;
    if (typeof value !== "object" || value === null) return null;
    const lastAccount =
      typeof value.lastAccount === "string" && value.lastAccount !== "" ? value.lastAccount : null;
    const machines: Record<string, string> = {};
    if (typeof value.machines === "object" && value.machines !== null) {
      for (const [id, owner] of Object.entries(value.machines)) {
        if (typeof owner === "string") machines[id] = owner;
      }
    }
    return { lastAccount, machines };
  } catch {
    return null;
  }
}

/**
 * The user id this window's data from before 2005 belongs to: 1434's last
 * account, else the Connect session record's.
 */
export function legacyDataOwner(store: StorageLike | null = storage()): string | null {
  return (
    readLegacyMachineOwners(store)?.lastAccount ?? readConnectSessionRecord()?.accountId ?? null
  );
}

/**
 * Machines another account saved into the data now bound to `account`. A
 * machine saved signed out or before owners were recorded stays, as 1434
 * itself counted it as the last account's.
 */
export function machinesOfOtherAccounts(
  owners: LegacyOwners,
  account: string,
  saved: ReadonlyArray<string>,
): ReadonlyArray<string> {
  return saved.filter((id) => {
    const owner = owners.machines[id];
    return owner !== undefined && !NOT_ANOTHER_ACCOUNT.has(owner) && owner !== account;
  });
}

export function deleteLegacyMachineOwners(store: StorageLike | null = storage()): void {
  try {
    store?.removeItem(LEGACY_MACHINE_OWNERS_KEY);
  } catch {
    // Read again on the next load.
  }
}
