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
  let state = claimEntry(initialAccountEntries, "main", profile("u1"), "x").state;
  for (let index = 2; index <= count; index += 1) {
    const added = addEntry(state, `e${index}`)!;
    state = claimEntry(added.state, added.id, profile(`u${index}`), "x").state;
  }
  return state;
};

describe("account entries", () => {
  it("gives the data from before accounts to the first account that signs in", () => {
    const { state, outcome } = claimEntry(initialAccountEntries, "main", profile("u1"), "x");
    expect(outcome).toEqual({ _tag: "ok" });
    expect(listedEntries(state).map((entry) => entry.id)).toEqual(["main"]);
  });

  it("never lets a second account into an entry that has an owner", () => {
    const signedOut = signOutEntry(withAccounts(1), "main");
    const { state, outcome } = claimEntry(signedOut, "main", profile("u2"), "e2");
    expect(outcome).toEqual({ _tag: "moved", toId: "e2" });
    expect(state.activeId).toBe("e2");
    expect(findEntry(state, "main")).toMatchObject({ signedIn: false, profile: { userId: "u1" } });
    expect(findEntry(state, "e2")).toMatchObject({ signedIn: true, profile: { userId: "u2" } });
  });

  it("switches to the entry of an account that is already here", () => {
    const added = addEntry(withAccounts(2), "e3")!;
    const { state, outcome } = claimEntry(added.state, added.id, profile("u1"), "x");
    expect(outcome).toEqual({ _tag: "moved", toId: "main" });
    expect(listedEntries(state)).toHaveLength(2);
  });

  it("lists nothing for a cancelled add and reuses its entry", () => {
    const first = addEntry(withAccounts(1), "e2")!;
    expect(listedEntries(first.state)).toHaveLength(1);
    const second = addEntry(first.state, "e3")!;
    expect(second.id).toBe("e2");
  });

  it("stops at five accounts, also for a sign-in inside an owned entry", () => {
    const full = withAccounts(5);
    expect(canAddEntry(full)).toBe(false);
    expect(addEntry(full, "e6")).toBeNull();
    const claim = claimEntry(full, "main", profile("u6"), "e6");
    expect(claim).toEqual({ state: full, outcome: { _tag: "full" } });
  });

  it("gives a removed account its old entry back", () => {
    const removed = removeEntry(withAccounts(2), "e2");
    expect(removed.activeId).toBe("main");
    expect(listedEntries(removed)).toHaveLength(1);
    const added = addEntry(removed, "e3")!;
    const { state, outcome } = claimEntry(added.state, added.id, profile("u2"), "x");
    expect(outcome).toEqual({ _tag: "moved", toId: "e2" });
    expect(listedEntries(state)).toHaveLength(2);
  });

  it("moves to a signed-in account when the current one is removed", () => {
    const state = signOutEntry(withAccounts(3), "main");
    expect(removeEntry(state, "e3").activeId).toBe("e2");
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
