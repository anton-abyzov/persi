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
import { homeLinkOwner } from "./homeLinkOwner";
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
    // Another tab that still sees the leftover session gets the same answer.
    expect(claimBrowserAccount(first.next, ADDING_ACCOUNT, profile("a")).claim).toEqual(
      first.claim,
    );
    // Once it signed out, picking the same account again in the chooser is a choice.
    const cleared: BrowserAccountsRecord = { ...first.next, addingCleared: true };
    expect(claimBrowserAccount(cleared, ADDING_ACCOUNT, profile("a")).claim).toEqual({
      status: "moving",
    });
    const added = claimBrowserAccount(cleared, ADDING_ACCOUNT, profile("c"));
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
      replacing: "a",
    };
    const inherited = claimBrowserAccount(record, "c", profile("a"));
    expect(inherited.claim).toEqual({
      status: "sign-in-as",
      accountId: "c",
      email: "c@example.com",
    });
    // Another tab, or a reload before the sign-out went through, still sees that session.
    expect(claimBrowserAccount(inherited.next, "c", profile("a")).claim.status).toBe("sign-in-as");
    // Once it is signed out, signing in as A again opens A instead of looping.
    const { replacing: _gone, ...signedOutOnce } = record;
    const changedMind = claimBrowserAccount(signedOutOnce, "c", profile("a"));
    expect(changedMind.claim).toEqual({ status: "moving" });
    expect(changedMind.next).toMatchObject({ active: "a" });
    const signedIn = claimBrowserAccount(record, "c", profile("c"));
    expect(signedIn.claim).toEqual({ status: "ok" });
    expect(signedIn.next.signInAs).toBeUndefined();
    expect(signedIn.next.replacing).toBeUndefined();
    // Another account signing in meanwhile is a choice: it opens, nobody is locked out.
    const other = claimBrowserAccount(record, "c", profile("d"));
    expect(other.claim).toEqual({ status: "moving" });
    expect(other.next).toMatchObject({ active: "d" });
    expect(other.next.signInAs).toBeUndefined();
    // A tab still on the account the switch left keeps the switch waiting.
    const stale = claimBrowserAccount(record, "a", profile("a"));
    expect(stale.claim).toEqual({ status: "ok" });
    expect(stale.next).toMatchObject({ active: "c", signInAs: "c", replacing: "a" });
  });

  it("refuses a sixth account instead of dropping a remembered one", () => {
    const accounts = ["a", "b", "c", "d", "e"].map(profile);
    const record: BrowserAccountsRecord = { active: "a", legacy: "a", accounts };
    const { claim, next } = claimBrowserAccount(record, "a", profile("f"));
    // The browser says why, so its notice offers no "Add account" that cannot work.
    expect(claim).toEqual({ status: "separate", reason: "full" });
    expect(next).toBe(record);
    expect(claimBrowserAccount(record, "a", profile("b")).claim).toEqual({ status: "moving" });
  });

  it("stops offering Add account at five", () => {
    const accounts = ["a", "b", "c", "d", "e"].map(profile);
    expect(browserAccountsState({ active: "a", legacy: "a", accounts }, "a", "a").canAdd).toBe(
      false,
    );
  });
});

describe("main's older data falls back to the home's Connect link (2005, Approach 5)", () => {
  const base = { hasHome: true, access: "granted" as const, failed: false, timedOut: false };
  it("names the linked account, waits for the server, and gives up on none", () => {
    expect(homeLinkOwner({ ...base, link: { linked: true, cloudUserId: "a" } })).toBe("a");
    expect(homeLinkOwner({ ...base, link: { linked: false, cloudUserId: null } })).toBeNull();
    expect(homeLinkOwner({ ...base, link: null })).toBeUndefined();
    expect(homeLinkOwner({ ...base, access: "unknown", link: null })).toBeUndefined();
    expect(homeLinkOwner({ ...base, link: null, failed: true })).toBeNull();
    expect(homeLinkOwner({ ...base, access: "unknown", link: null, timedOut: true })).toBeNull();
    // A home not found yet is waited for, so a second account cannot take main's data meanwhile.
    expect(homeLinkOwner({ ...base, hasHome: false, link: null })).toBeUndefined();
    expect(homeLinkOwner({ ...base, hasHome: false, link: null, timedOut: true })).toBeNull();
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
