// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const BROWSER_ACCOUNTS_KEY = "specwithcode.accounts.v1";
const LEGACY_MACHINE_OWNERS_KEY = "specwithcode.connect.machine-owners.v1";

const profile = (userId: string) => ({
  userId,
  name: userId.toUpperCase(),
  email: `${userId}@example.com`,
  imageUrl: null,
});
const stored = () => JSON.parse(localStorage.getItem(BROWSER_ACCOUNTS_KEY) ?? "null");

/** A tab loading now: the names are fixed when the page loads. */
async function loadTab() {
  vi.resetModules();
  const namespace = await import("../connection/accountNamespace");
  const { createBrowserAccountSwitcher } = await import("./accountSwitcher");
  const reload = vi.fn();
  return { namespace, reload, switcher: createBrowserAccountSwitcher(reload) };
}

afterEach(() => localStorage.clear());

describe("a browser tab's account (2005, AC-01, AC-06)", () => {
  it("takes the first account signed in to a fresh browser without a reload", async () => {
    const { namespace, reload, switcher } = await loadTab();
    expect(await switcher.claim(profile("b"), null)).toEqual({ status: "ok" });
    expect(reload).not.toHaveBeenCalled();
    expect(namespace.currentTabAccount()).toBe("b");
    expect(namespace.tabAccountIsCurrent()).toBe(true);
    expect(switcher.getState().accounts.map((account) => account.current)).toEqual([true]);
    // "Add account" comes back to it, and its inherited session is signed out once.
    expect(await switcher.add()).toBe("ok");
    expect(stored()).toMatchObject({ active: "+adding", returnTo: "b" });
    expect(stored().addingCleared).toBeUndefined();
  });

  it("goes back from a cancelled Add account to an owner not remembered yet", async () => {
    localStorage.setItem(
      LEGACY_MACHINE_OWNERS_KEY,
      JSON.stringify({ lastAccount: "a", machines: {} }),
    );
    const before = await loadTab();
    // Signed out: no session to inherit, so signing in as "a" later is a choice.
    expect(await before.switcher.add()).toBe("ok");
    expect(stored()).toMatchObject({ active: "+adding", returnTo: "a", addingCleared: true });
    const adding = await loadTab();
    expect(await adding.switcher.switchTo("a")).toBe("ok");
    expect(stored()).toMatchObject({ active: "a", signInAs: "a" });
    expect(stored().returnTo).toBeUndefined();
  });

  it("keeps 1434's record while this browser could not save who owns today's names", async () => {
    localStorage.setItem(
      LEGACY_MACHINE_OWNERS_KEY,
      JSON.stringify({ lastAccount: "a", machines: {} }),
    );
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    try {
      const { namespace } = await loadTab();
      expect(namespace.browserOwnerSaved()).toBe(false);
    } finally {
      setItem.mockRestore();
    }
    const { namespace } = await loadTab();
    expect(namespace.browserOwnerSaved()).toBe(true);
    expect(stored()).toMatchObject({ active: "a", legacy: "a" });
  });

  it("asks every tab to sign the switch's session out, and lets it back in once it went", async () => {
    const first = await loadTab();
    expect(await first.switcher.claim(profile("a"), null)).toEqual({ status: "ok" });
    localStorage.setItem(
      BROWSER_ACCOUNTS_KEY,
      JSON.stringify({ ...stored(), accounts: [profile("a"), profile("c")] }),
    );
    expect(await first.switcher.switchTo("c")).toBe("ok");
    expect(stored()).toMatchObject({ active: "c", signInAs: "c", replacing: "a" });
    // Two tabs reload into C and both still see A's session.
    const one = await loadTab();
    const two = await loadTab();
    expect((await one.switcher.claim(profile("a"), null)).status).toBe("sign-in-as");
    expect((await two.switcher.claim(profile("a"), null)).status).toBe("sign-in-as");
    expect(two.reload).not.toHaveBeenCalled();
    // Signed out: signing in as A again is a change of mind, which opens A.
    one.switcher.nobodySignedIn?.();
    expect(stored().replacing).toBeUndefined();
    expect(stored().signInAs).toBe("c");
    expect(await two.switcher.claim(profile("a"), null)).toEqual({ status: "moving" });
    expect(stored()).toMatchObject({ active: "a" });
  });

  it("asks every tab to sign the added-from session out, and lets it back in once it went", async () => {
    const first = await loadTab();
    expect(await first.switcher.claim(profile("a"), null)).toEqual({ status: "ok" });
    expect(await first.switcher.add()).toBe("ok");
    const one = await loadTab();
    const two = await loadTab();
    expect((await one.switcher.claim(profile("a"), null)).status).toBe("sign-in-as");
    expect((await two.switcher.claim(profile("a"), null)).status).toBe("sign-in-as");
    expect(stored()).toMatchObject({ active: "+adding", returnTo: "a" });
    one.switcher.nobodySignedIn?.();
    expect(stored().addingCleared).toBe(true);
    expect(await two.switcher.claim(profile("a"), null)).toEqual({ status: "moving" });
  });

  it("loads in a browser that refuses to read storage", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    try {
      const { namespace } = await loadTab();
      expect(namespace.currentTabAccount()).toBeNull();
    } finally {
      getItem.mockRestore();
    }
  });

  it("refuses the first account when it cannot record that it owns today's names", async () => {
    const { switcher } = await loadTab();
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    try {
      expect(await switcher.claim(profile("b"), null)).toEqual({
        status: "separate",
        reason: "unsaved",
      });
    } finally {
      setItem.mockRestore();
    }
  });
});
