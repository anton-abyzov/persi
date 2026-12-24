import { describe, expect, it } from "vite-plus/test";

import {
  addEntry,
  canAddEntry,
  claimEntry,
  findEntry,
  initialAccountEntries,
  listedEntries,
  parseAccountEntries,
  removeEntry,
  restoreEntry,
  signOutEntry,
  type AccountEntries,
} from "./accountEntries.ts";

const profile = (userId: string) => ({
  userId,
  name: userId,
  email: `${userId}@example.com`,
  imageUrl: null,
});

const withAccounts = (count: number): AccountEntries => {
  let state = claimEntry(initialAccountEntries, "main", profile("u1")).state;
  for (let index = 2; index <= count; index += 1) {
    const added = addEntry(state, `e${index}`)!;
    state = claimEntry(added.state, added.id, profile(`u${index}`)).state;
  }
  return state;
};

describe("account entries", () => {
  it("keeps today's data for the account it belonged to", () => {
    const other = claimEntry(initialAccountEntries, "main", profile("u2"), "u1");
    expect(other.outcome).toEqual({ status: "separate" });
    // The binding is remembered, so a later claim without the hint is refused too.
    expect(claimEntry(other.state, "main", profile("u2")).outcome.status).toBe("separate");
    expect(claimEntry(other.state, "main", profile("u1")).outcome.status).toBe("ok");
  });

  it("never lets a second account into an entry that has an owner", () => {
    const signedOut = signOutEntry(withAccounts(1), "main");
    const claim = claimEntry(signedOut, "main", profile("u2"));
    expect(claim).toEqual({ state: signedOut, outcome: { status: "separate" } });
  });

  it("points an account that is already here to its own entry", () => {
    const added = addEntry(withAccounts(2), "e3")!;
    const claim = claimEntry(added.state, added.id, profile("u1"));
    expect(claim.outcome).toEqual({ status: "elsewhere", accountId: "main" });
    expect(listedEntries(claim.state)).toHaveLength(2);
  });

  it("never offers main to Add account, even before its account is known", () => {
    expect(addEntry(initialAccountEntries, "e2")!.id).toBe("e2");
  });

  it("lists nothing for a cancelled add and reuses its entry", () => {
    const first = addEntry(withAccounts(1), "e2")!;
    expect(listedEntries(first.state)).toHaveLength(1);
    expect(addEntry(first.state, "e3")!.id).toBe("e2");
  });

  it("stops at five accounts", () => {
    const full = withAccounts(5);
    expect(canAddEntry(full)).toBe(false);
    expect(addEntry(full, "e6")).toBeNull();
    expect(canAddEntry(removeEntry(full, "e5"))).toBe(true);
  });

  it("gives a removed account its old entry back, unless the list is full", () => {
    const removed = removeEntry(withAccounts(2), "e2");
    expect(listedEntries(removed)).toHaveLength(1);
    const added = addEntry(removed, "e3")!;
    expect(claimEntry(added.state, added.id, profile("u2")).outcome).toEqual({
      status: "elsewhere",
      accountId: "e2",
    });
    expect(listedEntries(restoreEntry(removed, "e2")!)).toHaveLength(2);
    let full = removeEntry(withAccounts(5), "e2");
    full = claimEntry(addEntry(full, "e6")!.state, "e6", profile("u6")).state;
    expect(restoreEntry(full, "e2")).toBeNull();
    // Four listed and an add open: the add's sign-in would make six.
    const adding = addEntry(removeEntry(withAccounts(5), "e2"), "e6")!.state;
    expect(restoreEntry(adding, "e2")).toBeNull();
    // Unless the account signed in to that add: it leaves the add for its own entry.
    const restored = restoreEntry(adding, "e2", "e6")!;
    expect(listedEntries(restored)).toHaveLength(5);
    // The add is still open, but a sixth account cannot sign in to it.
    expect(claimEntry(restored, "e6", profile("u6")).outcome).toEqual({ status: "separate" });
  });

  it("moves on when the current account is removed and keeps the last one", () => {
    const three = { ...signOutEntry(withAccounts(3), "main"), activeId: "e3" };
    expect(removeEntry(three, "e3").activeId).toBe("e2");
    const one = withAccounts(1);
    expect(removeEntry(one, "main")).toBe(one);
    expect(findEntry(one, "main")!.removed).toBe(false);
  });

  it("reads back what it wrote and refuses unsafe or ambiguous documents", () => {
    const state = withAccounts(3);
    expect(parseAccountEntries(JSON.stringify(state))).toEqual(state);
    const [main, second] = state.entries;
    const bad = (entries: ReadonlyArray<unknown>) =>
      parseAccountEntries(JSON.stringify({ version: 1, activeId: "main", entries }));
    expect(bad([main, { ...second, id: "../x" }])).toBeNull();
    expect(bad([main, { ...second, profile: main!.profile }])).toBeNull();
    expect(bad([second])).toBeNull();
    expect(parseAccountEntries("{")).toBeNull();
  });
});
