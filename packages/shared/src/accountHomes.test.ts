import { describe, expect, it } from "vite-plus/test";

import { accountHome, accountOfHome, readAccountList } from "./accountHomes.ts";

describe("account homes", () => {
  it("finds the account and the root from a home", () => {
    expect(accountOfHome("/h/.specwithcode")).toEqual({ id: "main", root: "/h/.specwithcode" });
    expect(accountOfHome(accountHome("/h/.specwithcode", "ab12"))).toEqual({
      id: "ab12",
      root: "/h/.specwithcode",
    });
    // Folders beside the homes, and a root that happens to be called like one.
    expect(accountOfHome("/h/r/accounts/usage-owned").id).toBe("main");
    expect(accountOfHome("/h/r/accounts/main").id).toBe("main");
  });

  it("names accounts and drops what it cannot read", () => {
    const list = {
      version: 1,
      entries: [
        { id: "main", profile: { userId: "u1", name: "Ann", email: "" } },
        { id: "ab12", profile: null },
        { id: "cd34", profile: { userId: "u2", name: "Bo" }, removed: true },
        { id: "../x", profile: null },
        3,
      ],
    };
    expect(readAccountList(JSON.stringify(list))).toEqual([
      { id: "main", name: "Ann", email: null },
      { id: "ab12", name: null, email: null, adding: true },
      { id: "cd34", name: "Bo", email: null, removed: true },
    ]);
    expect(readAccountList("{")).toEqual([]);
    expect(readAccountList("null")).toEqual([]);
  });
});
