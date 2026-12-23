import { describe, expect, it } from "vite-plus/test";

import {
  ADDING_ACCOUNT,
  accountNameSuffix,
  BROWSER_ACCOUNTS_KEY,
  LEGACY_MACHINE_OWNERS_KEY,
  LEGACY_SESSION_RECORD_KEY,
  readBrowserAccounts,
  type BrowserAccountsRecord,
} from "../connection/accountNamespace";
import { browserAccountsState, claimBrowserAccount } from "./accountSwitcher";
import { machinesOfOtherAccounts, readLegacyMachineOwners } from "./legacyMachineOwners";

function memoryStorage(entries: Record<string, string> = {}) {
  const values = new Map(Object.entries(entries));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

const profile = (userId: string) => ({
  userId,
  name: userId.toUpperCase(),
  email: `${userId}@example.com`,
  imageUrl: null,
});

describe("a browser keeps each account's data under its own names (2005, AC-08)", () => {
  it("binds today's names to 1434's last account before that record goes", () => {
    const storage = memoryStorage({
      [LEGACY_MACHINE_OWNERS_KEY]: JSON.stringify({ lastAccount: "a", machines: {} }),
      [LEGACY_SESSION_RECORD_KEY]: JSON.stringify({ accountId: "b", expireAt: 1 }),
    });
    const record = readBrowserAccounts(storage);
    expect(record).toEqual({ active: "a", legacy: "a", accounts: [] });
    // Written once, so deleting 1434's record later changes nothing.
    storage.removeItem(LEGACY_MACHINE_OWNERS_KEY);
    expect(JSON.parse(storage.getItem(BROWSER_ACCOUNTS_KEY) ?? "null")).toEqual(record);
    expect(readBrowserAccounts(storage).legacy).toBe("a");
  });

  it("falls back to the session record's account, else binds nobody yet", () => {
    const fromRecord = memoryStorage({
      [LEGACY_SESSION_RECORD_KEY]: JSON.stringify({ accountId: "b", expireAt: 1 }),
    });
    expect(readBrowserAccounts(fromRecord).legacy).toBe("b");
    expect(readBrowserAccounts(memoryStorage()).legacy).toBeNull();
  });

  it("moves a different account signing in to its own empty names, so 1434's findings 2-4 cannot happen", () => {
    const record: BrowserAccountsRecord = { active: "a", legacy: "a", accounts: [] };
    const { claim, next } = claimBrowserAccount(record, "a", profile("b"));
    // B never runs on A's catalog: nothing of A's is dropped, shown to B or re-saved under B.
    expect(claim).toEqual({ status: "moving" });
    expect(next.active).toBe("b");
    expect(accountNameSuffix(next, "a")).toBe("");
    expect(accountNameSuffix(next, next.active)).toBe(":account:b");
    // Switching back finds A's data where it was.
    const back = claimBrowserAccount({ ...next, active: "a" }, "a", profile("a"));
    expect(back.claim).toEqual({ status: "ok" });
    expect(accountNameSuffix(back.next, "a")).toBe("");
  });

  it("lets the first account own today's names when none was known", () => {
    const { claim, next } = claimBrowserAccount(
      { active: null, legacy: null, accounts: [] },
      null,
      profile("a"),
    );
    expect(claim).toEqual({ status: "ok" });
    expect(next).toMatchObject({ active: "a", legacy: "a", accounts: [profile("a")] });
  });

  it("signs out the session an added tab inherited, once, then accepts the new account", () => {
    const adding: BrowserAccountsRecord = {
      active: ADDING_ACCOUNT,
      legacy: "a",
      accounts: [profile("a")],
      returnTo: "a",
    };
    const first = claimBrowserAccount(adding, ADDING_ACCOUNT, profile("a"));
    expect(first.claim).toEqual({ status: "sign-in-as", accountId: ADDING_ACCOUNT, email: null });
    // Picking the same account again in the chooser is a choice, not the leftover session.
    expect(claimBrowserAccount(first.next, ADDING_ACCOUNT, profile("a")).claim).toEqual({
      status: "moving",
    });
    const added = claimBrowserAccount(first.next, ADDING_ACCOUNT, profile("c"));
    expect(added.claim).toEqual({ status: "moving" });
    expect(added.next).toEqual({
      active: "c",
      legacy: "a",
      accounts: [profile("a"), profile("c")],
    });
    expect(browserAccountsState(added.next, "c", "c").accounts.map((a) => a.current)).toEqual([
      false,
      true,
    ]);
  });

  it("asks a switched tab to sign in as its account with the address filled in", () => {
    const record: BrowserAccountsRecord = {
      active: "c",
      legacy: "a",
      accounts: [profile("a"), profile("c")],
      signInAs: "c",
    };
    expect(claimBrowserAccount(record, "c", profile("a")).claim).toEqual({
      status: "sign-in-as",
      accountId: "c",
      email: "c@example.com",
    });
    const signedIn = claimBrowserAccount(record, "c", profile("c"));
    expect(signedIn.claim).toEqual({ status: "ok" });
    expect(signedIn.next.signInAs).toBeUndefined();
  });

  it("stops offering Add account at five", () => {
    const accounts = ["a", "b", "c", "d", "e"].map(profile);
    expect(browserAccountsState({ active: "a", legacy: "a", accounts }, "a", "a").canAdd).toBe(
      false,
    );
  });
});

describe("the upgrade forgets only machines another account saved (2005, finding 14)", () => {
  it("keeps machines saved signed out or before owners were recorded", () => {
    const owners = readLegacyMachineOwners(
      memoryStorage({
        [LEGACY_MACHINE_OWNERS_KEY]: JSON.stringify({
          lastAccount: "a",
          machines: { mine: "a", theirs: "b", signedOut: "", unknown: "?" },
        }),
      }),
    );
    expect(owners).not.toBeNull();
    expect(
      machinesOfOtherAccounts(owners!, "a", ["mine", "theirs", "signedOut", "unknown", "new"]),
    ).toEqual(["theirs"]);
  });
});
