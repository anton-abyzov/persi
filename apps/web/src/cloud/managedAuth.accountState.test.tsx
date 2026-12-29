// @vitest-environment jsdom
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import type { AccountClaim } from "./accountSwitcher";
import {
  readClaimedConnectAccount,
  readClaimRefusal,
  setClaimedConnectAccount,
  setClaimRefusal,
} from "./connectAccountClaim";
import { connectAccountStateAtom } from "./connectAccountState";
import {
  clearConnectSessionRecord,
  readConnectSessionRecord,
  writeConnectSessionRecord,
} from "./connectSessionRecord";
import { ManagedRelayAuthProvider } from "./managedAuth";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const clerkSession = vi.hoisted(() => ({ current: null as { expireAt: Date } | null }));
const removeRelayEnvironments = vi.hoisted(() => vi.fn(async () => ({})));
const signOut = vi.hoisted(() => vi.fn(async () => {}));
// What `useClerk()` reports besides signOut: whether it loaded and who is signed in.
const clerkState = vi.hoisted(() => ({ loaded: true, user: null as { id: string } | null }));
// Listeners added through `useClerk().addListener`, called with what Clerk reports.
const clerkListeners = vi.hoisted(() => new Set<(resources: Record<string, unknown>) => void>());
const mounted = vi.hoisted(() => ({ reconciler: 0, guard: 0, link: 0 }));
// The account the home's Connect link names; undefined while its server has not answered.
const homeLink = vi.hoisted(() => ({ current: null as string | null | undefined }));
// null: an older desktop build without the accounts bridge.
const switcher = vi.hoisted(() => ({
  current: null as null | {
    claim: ReturnType<typeof vi.fn>;
    getState: () => { accounts: ReadonlyArray<{ id: string; name: string; email: string }> };
    onSignOut: (listener: () => void) => () => void;
    signedOut: ReturnType<typeof vi.fn>;
    nobodySignedIn?: ReturnType<typeof vi.fn>;
  },
}));

vi.mock("@clerk/react", () => ({
  useAuth: () => auth.current,
  useSession: () => ({ session: clerkSession.current }),
  useUser: () => ({
    user:
      typeof auth.current.userId === "string"
        ? {
            id: auth.current.userId,
            fullName: "Second Person",
            primaryEmailAddress: { emailAddress: "second@example.com" },
            hasImage: false,
            imageUrl: "",
          }
        : null,
  }),
  useClerk: () => ({
    signOut,
    loaded: clerkState.loaded,
    user: clerkState.user,
    addListener: (listener: (resources: Record<string, unknown>) => void) => {
      clerkListeners.add(listener);
      return () => void clerkListeners.delete(listener);
    },
  }),
}));
vi.mock("./accountSwitcher", () => ({
  getAccountSwitcher: () => switcher.current,
  setAccountSession: () => {},
}));
vi.mock("@specweave-studio/client-runtime/relay", () => ({
  ManagedRelay: { ManagedRelayClient: { pipe: () => ({}) } },
  setManagedRelaySession: () => {},
}));
vi.mock("@specweave-studio/client-runtime/state/runtime", () => ({
  reportAtomCommandResult: () => {},
  settleAsyncResult: async (run: () => unknown) => run(),
  settlePromise: async (run: () => Promise<unknown>) => {
    await run();
    return {};
  },
}));
vi.mock("../connection/catalog", () => ({ environmentCatalog: { removeRelayEnvironments: {} } }));
vi.mock("../lib/runtime", () => ({
  runtime: { runPromise: async () => null, runPromiseExit: async () => ({}) },
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => removeRelayEnvironments }));
vi.mock("./CloudEnvironmentLinkDriver", () => ({
  CloudEnvironmentLinkDriver: () => {
    mounted.link += 1;
    return null;
  },
}));
vi.mock("./ConnectRouteReconciler", () => ({
  ConnectRouteReconciler: () => {
    mounted.reconciler += 1;
    return null;
  },
}));
vi.mock("./LegacyMachineOwnersUpgrade", () => ({ LegacyMachineOwnersUpgrade: () => null }));
vi.mock("./ConnectSessionGuard", () => ({
  ConnectSessionGuard: () => {
    mounted.guard += 1;
    return null;
  },
}));
vi.mock("./ConnectRenewResume", () => ({ ConnectRenewResume: () => null }));
vi.mock("./homeLinkOwner", () => ({ useHomeLinkOwner: () => homeLink.current }));
vi.mock("./publicConfig", () => ({ resolveRelayClerkTokenOptions: () => ({}) }));

const getToken = async () => null;
const account = () => appAtomRegistry.get(connectAccountStateAtom);

let renderer: ReactTestRenderer | null = null;
async function show(next: Record<string, unknown>) {
  auth.current = next;
  await act(async () => {
    if (renderer === null)
      renderer = create(<ManagedRelayAuthProvider>{null}</ManagedRelayAuthProvider>);
    else renderer.update(<ManagedRelayAuthProvider>{null}</ManagedRelayAuthProvider>);
  });
}

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  clerkSession.current = null;
  clearConnectSessionRecord();
  removeRelayEnvironments.mockClear();
  signOut.mockClear();
  clerkListeners.clear();
  Object.assign(clerkState, { loaded: true, user: null });
  delete (window as { __clerk_internal_electron?: unknown }).__clerk_internal_electron;
  switcher.current = null;
  homeLink.current = null;
  setClaimedConnectAccount(null);
  setClaimRefusal(null);
  Object.assign(mounted, { reconciler: 0, guard: 0, link: 0 });
});

describe("the provider writes this window's Connect account state (1417)", () => {
  it("stays unknown while Clerk loads, then follows Clerk's settled answer", async () => {
    await show({ isLoaded: false, isSignedIn: undefined, userId: null, getToken });
    expect(account()).toBe("unknown");
    await show({ isLoaded: true, isSignedIn: false, userId: null, getToken });
    expect(account()).toBe("signed-out");
    await show({ isLoaded: true, isSignedIn: true, userId: "user-1", getToken });
    expect(account()).toBe("signed-in");
    await show({ isLoaded: true, isSignedIn: false, userId: null, getToken });
    expect(account()).toBe("signed-out");
  });

  it("goes back to unknown when Clerk reloads or the provider unmounts", async () => {
    await show({ isLoaded: true, isSignedIn: false, userId: null, getToken });
    expect(account()).toBe("signed-out");
    await show({ isLoaded: false, isSignedIn: undefined, userId: null, getToken });
    expect(account()).toBe("unknown");
    await show({ isLoaded: true, isSignedIn: false, userId: null, getToken });
    await act(async () => renderer?.unmount());
    renderer = null;
    expect(account()).toBe("unknown");
  });
});

const HOUR = 3_600_000;
const signedIn = (userId: string, expireAt: number) => {
  clerkSession.current = { expireAt: new Date(expireAt) };
  return { isLoaded: true, isSignedIn: true, userId, getToken };
};
const signedOut = () => {
  clerkSession.current = null;
  return { isLoaded: true, isSignedIn: false, userId: null, getToken };
};

describe("a sign-out keeps the machines reached through Connect only after an expiry or a renew (1417, AC-16)", () => {
  it("records whose sign-in this is and when it ends", async () => {
    const expireAt = Date.now() + 5 * HOUR;
    await show(signedIn("user-1", expireAt));
    expect(readConnectSessionRecord()).toEqual({ accountId: "user-1", expireAt });
  });

  it("removes them when the sign-in ends early, as a person's sign-out does", async () => {
    await show(signedIn("user-1", Date.now() + 5 * HOUR));
    await show(signedOut());
    expect(removeRelayEnvironments).toHaveBeenCalledTimes(1);
    expect(readConnectSessionRecord()).toBeNull();
  });

  it("keeps them when the sign-in ran out while the window was open", async () => {
    await show(signedIn("user-1", Date.now() + 5 * HOUR));
    // Clerk's seven days are up.
    writeConnectSessionRecord({ accountId: "user-1", expireAt: Date.now() - 1 });
    await show(signedOut());
    expect(removeRelayEnvironments).not.toHaveBeenCalled();
    expect(readConnectSessionRecord()?.accountId).toBe("user-1");
  });

  it("keeps them when the window opens after the sign-in ran out", async () => {
    writeConnectSessionRecord({ accountId: "user-1", expireAt: Date.now() - HOUR });
    await show({ isLoaded: false, isSignedIn: undefined, userId: null, getToken });
    await show(signedOut());
    expect(removeRelayEnvironments).not.toHaveBeenCalled();
  });

  it("removes them at a signed-out start with no record, as before", async () => {
    await show(signedOut());
    expect(removeRelayEnvironments).toHaveBeenCalledTimes(1);
  });

  it("keeps them through a renew, and the same account signing in keeps them", async () => {
    const expireAt = Date.now() + 5 * HOUR;
    await show(signedIn("user-1", expireAt));
    writeConnectSessionRecord({ accountId: "user-1", expireAt, renewStartedAt: Date.now() });
    await show(signedOut());
    await show(signedIn("user-1", Date.now() + 7 * 24 * HOUR));
    expect(removeRelayEnvironments).not.toHaveBeenCalled();
    expect(readConnectSessionRecord()?.renewStartedAt).toBeUndefined();
  });

  it("removes kept machines before another account's session starts", async () => {
    writeConnectSessionRecord({ accountId: "user-1", expireAt: Date.now() - HOUR });
    await show(signedOut());
    expect(removeRelayEnvironments).not.toHaveBeenCalled();
    const expireAt = Date.now() + 7 * 24 * HOUR;
    await show(signedIn("user-2", expireAt));
    expect(removeRelayEnvironments).toHaveBeenCalledTimes(1);
    expect(readConnectSessionRecord()).toEqual({ accountId: "user-2", expireAt });
  });

  it("removes kept machines when the window opens signed in as another account", async () => {
    writeConnectSessionRecord({ accountId: "user-1", expireAt: Date.now() - HOUR });
    await show(signedIn("user-2", Date.now() + 7 * 24 * HOUR));
    expect(removeRelayEnvironments).toHaveBeenCalledTimes(1);
  });
});

describe("nothing uses the Clerk token before the account entry accepts the user (2005, AC-05)", () => {
  function answering() {
    let answer: (claim: AccountClaim) => void = () => {};
    const claim = vi.fn(
      () =>
        new Promise<AccountClaim>((resolve) => {
          answer = resolve;
        }),
    );
    switcher.current = {
      claim,
      getState: () => ({
        accounts: [{ id: "main", name: "First Person", email: "first@example.com" }],
      }),
      onSignOut: () => () => {},
      signedOut: vi.fn(),
      nobodySignedIn: vi.fn(),
    };
    return { claim, answer: (next: AccountClaim) => act(async () => answer(next)) };
  }

  it("mounts the reconciler, guard, link driver and session record only after an ok", async () => {
    const { claim, answer } = answering();
    const expireAt = Date.now() + 5 * HOUR;
    await show(signedIn("user-2", expireAt));
    expect(claim).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-2", email: "second@example.com" }),
      null,
    );
    expect(account()).toBe("unknown");
    expect(mounted).toEqual({ reconciler: 0, guard: 0, link: 0 });
    expect(readConnectSessionRecord()).toBeNull();

    await answer({ status: "ok" });
    await show(signedIn("user-2", expireAt));
    expect(account()).toBe("signed-in");
    expect(mounted.reconciler).toBeGreaterThan(0);
    expect(mounted.guard).toBeGreaterThan(0);
    expect(mounted.link).toBeGreaterThan(0);
    expect(readConnectSessionRecord()).toEqual({ accountId: "user-2", expireAt });
  });

  it("waits for the home's Connect link when no record names the older data's owner", async () => {
    const { claim } = answering();
    homeLink.current = undefined;
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    expect(claim).not.toHaveBeenCalled();
    homeLink.current = "user-1";
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    expect(claim).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-2" }), "user-1");
  });

  it("signs a user another account holds out again, with no account cleanup", async () => {
    const { answer } = answering();
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    await answer({ status: "elsewhere", accountId: "main" });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(readClaimRefusal()).toEqual({
      kind: "elsewhere",
      accountId: "main",
      name: "First Person",
      email: "first@example.com",
    });
    await show(signedOut());
    expect(removeRelayEnvironments).not.toHaveBeenCalled();
    expect(switcher.current?.signedOut).not.toHaveBeenCalled();
    expect(mounted).toEqual({ reconciler: 0, guard: 0, link: 0 });
  });

  it("asks once per refused session, and again after it signed out", async () => {
    const { claim, answer } = answering();
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    await answer({ status: "sign-in-as", accountId: "e2", email: null });
    // The sign-out is on its way: a re-render must not ask again, whose answer may differ.
    homeLink.current = "user-1";
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    expect(claim).toHaveBeenCalledTimes(1);
    await show(signedOut());
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it("says nobody is signed in only once Clerk has loaded", async () => {
    answering();
    const nobodySignedIn = switcher.current!.nobodySignedIn!;
    await show({ isLoaded: false, isSignedIn: undefined, userId: null, getToken });
    // Still loading: a switch's inherited session may yet show up.
    expect(nobodySignedIn).not.toHaveBeenCalled();
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    expect(nobodySignedIn).not.toHaveBeenCalled();
    await show(signedOut());
    expect(nobodySignedIn).toHaveBeenCalledTimes(1);
  });

  it("offers a separate account its own entry and leaves this window's data alone", async () => {
    const { answer } = answering();
    writeConnectSessionRecord({ accountId: "user-1", expireAt: Date.now() + HOUR });
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    await answer({ status: "separate" });
    expect(readClaimRefusal()).toEqual({ kind: "separate", email: "second@example.com" });
    await show(signedOut());
    expect(removeRelayEnvironments).not.toHaveBeenCalled();
    expect(readConnectSessionRecord()?.accountId).toBe("user-1");
  });

  it("reports a real sign-out of the accepted account", async () => {
    const { answer } = answering();
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    await answer({ status: "ok" });
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    await show(signedOut());
    expect(switcher.current?.signedOut).toHaveBeenCalledTimes(1);
    expect(removeRelayEnvironments).toHaveBeenCalledTimes(1);
  });
});

describe("a sign-out the app asks this window for (2005)", () => {
  function asking() {
    let ask: () => void = () => {};
    const signedOutCall = vi.fn();
    switcher.current = {
      claim: vi.fn(async () => ({ status: "ok" }) as AccountClaim),
      getState: () => ({ accounts: [] }),
      onSignOut: (listener) => {
        ask = listener;
        return () => {};
      },
      signedOut: signedOutCall,
    };
    return { signedOut: signedOutCall, ask: () => act(async () => ask()) };
  }

  it("answers at once when the window is signed out already", async () => {
    const { ask, signedOut: told } = asking();
    await show(signedOut());
    await ask();
    expect(signOut).not.toHaveBeenCalled();
    expect(told).toHaveBeenCalledOnce();
  });

  it("drops the account and answers when Clerk cannot sign out offline", async () => {
    const { ask, signedOut: told } = asking();
    const clearToken = vi.fn(async (_key: string) => {});
    (window as { __clerk_internal_electron?: unknown }).__clerk_internal_electron = {
      tokenCache: { clearToken },
    };
    clerkState.user = { id: "user-2" };
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    await act(async () => setClaimedConnectAccount("user-2"));
    signOut.mockRejectedValueOnce(new Error("offline"));
    await ask();
    expect(signOut).toHaveBeenCalledOnce();
    expect(clearToken).toHaveBeenCalledWith("__clerk_client_jwt");
    expect(readClaimedConnectAccount()).toBeNull();
    expect(account()).toBe("unknown");
    expect(told).toHaveBeenCalledOnce();
  });

  it("signs out a user that a load still on its way brings back", async () => {
    const { ask, signedOut: told } = asking();
    clerkState.loaded = false;
    await show({ isLoaded: false, isSignedIn: undefined, userId: null, getToken });
    await ask();
    expect(told).toHaveBeenCalledOnce();
    await act(async () => {
      for (const listener of clerkListeners) listener({ client: {}, user: { id: "user-2" } });
    });
    expect(signOut).toHaveBeenCalledOnce();
    clerkState.loaded = true;
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    expect(switcher.current?.claim).not.toHaveBeenCalled();
    expect(readClaimedConnectAccount()).toBeNull();
    await show(signedOut());
  });

  it("does not take the account back from a claim answered after the sign-out", async () => {
    let answer: (claim: AccountClaim) => void = () => {};
    let ask: () => void = () => {};
    switcher.current = {
      claim: vi.fn(() => new Promise<AccountClaim>((resolve) => (answer = resolve))),
      getState: () => ({ accounts: [] }),
      onSignOut: (listener) => {
        ask = listener;
        return () => {};
      },
      signedOut: vi.fn(),
    };
    clerkState.user = { id: "user-2" };
    await show(signedIn("user-2", Date.now() + 5 * HOUR));
    signOut.mockRejectedValueOnce(new Error("offline"));
    await act(async () => ask());
    await act(async () => answer({ status: "ok" }));
    expect(readClaimedConnectAccount()).toBeNull();
    await show(signedOut());
  });
});
