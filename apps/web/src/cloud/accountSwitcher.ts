import type {
  DesktopAccountProfile,
  DesktopAccountsBridge,
  DesktopAccountsState,
} from "@specweave-studio/contracts";
import { useSyncExternalStore } from "react";

import {
  ADDING_ACCOUNT,
  BROWSER_ACCOUNTS_KEY,
  bindTabAccount,
  type BrowserAccountsRecord,
  currentTabAccount,
  MAX_BROWSER_ACCOUNTS,
  readBrowserAccounts,
  type RememberedAccount,
  tabAccountIsCurrent,
  writeBrowserAccounts,
} from "../connection/accountNamespace";
import { isHostedStaticApp } from "../hostedPairing";
import { hasCloudPublicConfig } from "./publicConfig";

/**
 * Several Persi accounts side by side, as Instagram does it (2005). The
 * desktop app runs each account in a process of its own and this window only
 * sees the list; a browser remembers accounts and switches by signing in.
 */
export interface SwitcherAccount {
  readonly id: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly imageUrl: string | null;
  /** False: opening it asks for a sign-in ("Needs sign-in"). */
  readonly signedIn: boolean;
  readonly current: boolean;
  /** Threads with new notifications in that account. */
  readonly unread?: number;
  /** The desktop app's first account, whose process is the app itself and keeps running. */
  readonly main?: boolean;
  /** It closed unexpectedly too often and is not started again until it is chosen. */
  readonly stopped?: "crashed";
  /** The environment id of that account's own server on this computer (desktop). */
  readonly environmentId?: string;
}

export interface AccountSwitcherState {
  readonly accounts: ReadonlyArray<SwitcherAccount>;
  readonly canAdd: boolean;
  /** This window was opened by "Add account" and nobody has signed in yet. */
  readonly adding: boolean;
  /** The account "Back" returns to while adding. */
  readonly returnTo: string | null;
  /** A browser signs in to switch, so other rows never say "Needs sign-in". */
  readonly switchSignsIn: boolean;
  /**
   * This window is an extra account's in the desktop app: Tailscale Serve and WSL work in
   * the first account only.
   */
  readonly extraAccount?: boolean;
  /** No other account starts until the background service is updated. */
  readonly othersBlocked?: "service-outdated";
}

/** Why a browser could not take an account in. */
export type BrowserClaimRefusal = "full" | "unsaved";

export type AccountSwitchOutcome = "ok" | "full" | "not-found" | "failed" | "service-outdated";

export type AccountClaim =
  | { readonly status: "ok" }
  /** The account is on the list already; `accountId` opens it. */
  | { readonly status: "elsewhere"; readonly accountId: string }
  /**
   * This window belongs to another account; the new one needs "Add account". A browser says
   * why instead: its list is full, or it could not save the list.
   */
  | { readonly status: "separate"; readonly reason?: BrowserClaimRefusal }
  /** The browser reloads into the account's own data; nothing runs meanwhile. */
  | { readonly status: "moving" }
  /** A switch waits for this account's sign-in; the session that is there goes. */
  | { readonly status: "sign-in-as"; readonly accountId: string; readonly email: string | null };

/** What only Clerk can do, handed in by the window's Clerk provider. */
export interface AccountSession {
  readonly signOut: () => Promise<void>;
}

export interface AccountSwitcher {
  readonly kind: "desktop" | "browser";
  readonly getState: () => AccountSwitcherState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly switchTo: (accountId: string) => Promise<AccountSwitchOutcome>;
  readonly add: () => Promise<AccountSwitchOutcome>;
  /** Signs this window's account out; it stays on the list. */
  readonly signOut: () => Promise<void>;
  /** Takes an account off the list. Its local data stays. */
  readonly remove: (accountId: string) => Promise<void>;
  readonly signOutAll: () => Promise<void>;
  /** Asks to use the account that signed in to this window. */
  readonly claim: (
    profile: DesktopAccountProfile,
    previousOwner: string | null,
  ) => Promise<AccountClaim>;
  /** This window's claimed account signed out for real. */
  readonly signedOut: () => void;
  /**
   * Clerk loaded and nobody is signed in (a browser): a switch's inherited session is gone,
   * so signing in as that account again is a choice.
   */
  readonly nobodySignedIn?: () => void;
  /** Another window asked this one to sign out. */
  readonly onSignOut: (listener: () => void) => () => void;
}

const EMPTY_STATE: AccountSwitcherState = {
  accounts: [],
  canAdd: false,
  adding: false,
  returnTo: null,
  switchSignsIn: false,
};

let session: AccountSession | null = null;
/** The Clerk provider hands this in; null outside it. */
export function setAccountSession(next: AccountSession | null): void {
  session = next;
}
const signOutSession = () => session?.signOut() ?? Promise.resolve();

function createStore<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next: T) => {
      value = next;
      // A copy: a listener that subscribes again while being told is told next time, not
      // in this pass (a Set also visits what is added while it is walked, without end).
      for (const listener of [...listeners]) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export function desktopAccountsState(
  state: DesktopAccountsState,
  returnTo: string | null,
): AccountSwitcherState {
  return {
    accounts: state.accounts.map((account) => ({
      id: account.id,
      name: account.name,
      email: account.email,
      imageUrl: account.imageUrl,
      signedIn: account.signedIn,
      current: account.current,
      ...(account.unread === undefined ? {} : { unread: account.unread }),
      ...(account.main ? { main: true } : {}),
      ...(account.stopped === undefined ? {} : { stopped: account.stopped }),
      ...(account.environmentId === undefined ? {} : { environmentId: account.environmentId }),
    })),
    canAdd: state.canAdd,
    adding: state.adding,
    returnTo,
    switchSignsIn: false,
    ...(state.extraAccount === true ? { extraAccount: true } : {}),
    ...(state.othersBlocked === undefined ? {} : { othersBlocked: state.othersBlocked }),
  };
}

export function createDesktopAccountSwitcher(bridge: DesktopAccountsBridge): AccountSwitcher {
  const store = createStore(EMPTY_STATE);
  let raw: DesktopAccountsState | null = null;
  // The account that was shown before this window's "Add account", for "Back".
  let returnTo: string | null = null;
  const publish = (next: DesktopAccountsState) => {
    raw = next;
    if (!next.adding) returnTo = null;
    else if (returnTo === null) {
      // The window does not know which one was shown; the main account, else any signed in.
      const others = next.accounts.filter((account) => account.signedIn && !account.current);
      returnTo = (others.find((account) => account.main) ?? others[0])?.id ?? null;
    }
    store.set(desktopAccountsState(next, returnTo));
  };
  void bridge.getState().then(
    (state) => raw ?? publish(state),
    () => undefined,
  );
  bridge.onState(publish);
  return {
    kind: "desktop",
    getState: store.get,
    subscribe: store.subscribe,
    switchTo: (accountId) => bridge.switchTo(accountId),
    add: () => bridge.add(),
    signOut: signOutSession,
    remove: (accountId) => bridge.remove(accountId),
    signOutAll: () => bridge.signOutAll(),
    claim: (profile, previousOwner) => bridge.claim(profile, previousOwner),
    signedOut: () => void bridge.signedOut().catch(() => undefined),
    onSignOut: (listener) => bridge.onSignOut(listener),
  };
}

export function browserAccountsState(
  record: BrowserAccountsRecord,
  tab: string | null,
  claimed: string | null,
): AccountSwitcherState {
  return {
    accounts: record.accounts.map((account) => ({
      id: account.userId,
      name: account.name,
      email: account.email,
      imageUrl: account.imageUrl,
      signedIn: account.userId === claimed,
      current: account.userId === tab,
    })),
    canAdd: tab !== ADDING_ACCOUNT && record.accounts.length < MAX_BROWSER_ACCOUNTS,
    adding: tab === ADDING_ACCOUNT,
    returnTo: tab === ADDING_ACCOUNT ? (record.returnTo ?? null) : null,
    switchSignsIn: true,
  };
}

/** The list with this account in it; null when it is new and five are there already. */
function remember(record: BrowserAccountsRecord, profile: DesktopAccountProfile) {
  const entry: RememberedAccount = {
    userId: profile.userId,
    name: profile.name,
    email: profile.email,
    imageUrl: profile.imageUrl,
  };
  const known = record.accounts.some((account) => account.userId === profile.userId);
  if (known) {
    return record.accounts.map((account) => (account.userId === profile.userId ? entry : account));
  }
  return record.accounts.length >= MAX_BROWSER_ACCOUNTS ? null : [...record.accounts, entry];
}

/**
 * Decides, in a browser tab, whether the signed-in user may use the tab's data
 * (AC-05, findings 4 and 16). Pure: the caller writes the record and reloads.
 */
export function claimBrowserAccount(
  record: BrowserAccountsRecord,
  tab: string | null,
  profile: DesktopAccountProfile,
): { readonly claim: AccountClaim; readonly next: BrowserAccountsRecord } {
  const user = profile.userId;
  const remembered = remember(record, profile);
  // A sixth account never pushes a remembered one off the list.
  if (remembered === null) return { claim: { status: "separate", reason: "full" }, next: record };
  const accounts = remembered;
  // No account ever used today's names: the first one to sign in owns them.
  if (tab === null && record.legacy === null) {
    return { claim: { status: "ok" }, next: { ...record, active: user, legacy: user, accounts } };
  }
  if (tab === user) {
    // A tab another tab switched away from keeps that switch's sign-in waiting.
    if (record.active !== tab) return { claim: { status: "ok" }, next: { ...record, accounts } };
    const { signInAs: _done, replacing: _gone, ...rest } = record;
    return { claim: { status: "ok" }, next: { ...rest, accounts } };
  }
  // "Add account" in a browser starts with the session of the account it came
  // from, which Clerk keeps until it signs out (single session).
  if (tab === ADDING_ACCOUNT && user === record.returnTo && record.addingCleared !== true) {
    return {
      claim: { status: "sign-in-as", accountId: ADDING_ACCOUNT, email: null },
      // As below: every tab signs this session out, until `nobodySignedIn` says it went.
      next: record,
    };
  }
  // Only the session the switch started from goes; any other sign-in is a choice.
  if (
    tab !== null &&
    tab !== ADDING_ACCOUNT &&
    record.signInAs === tab &&
    record.replacing !== undefined &&
    user === record.replacing
  ) {
    const email = record.accounts.find((account) => account.userId === tab)?.email ?? null;
    // Every tab and reload that still sees this session gets the same answer, until
    // `nobodySignedIn` says it went.
    return { claim: { status: "sign-in-as", accountId: tab, email }, next: record };
  }
  // Signed in through "Add account", Clerk's own page or another tab: that
  // account's own data opens, never this tab's.
  const {
    returnTo: _back,
    signInAs: _wait,
    replacing: _from,
    addingCleared: _cleared,
    ...rest
  } = record;
  return { claim: { status: "moving" }, next: { ...rest, active: user, accounts } };
}

export function createBrowserAccountSwitcher(
  reload: () => void = () => window.location.reload(),
): AccountSwitcher {
  let claimed: string | null = null;
  const state = () => browserAccountsState(readBrowserAccounts(), currentTabAccount(), claimed);
  const store = createStore(state());
  const refresh = () => store.set(state());
  // Every tab follows the account the browser shows (finding 16).
  window.addEventListener("storage", (event) => {
    if (event.key !== BROWSER_ACCOUNTS_KEY) return;
    if ((readBrowserAccounts().active ?? null) !== currentTabAccount()) reload();
    else refresh();
  });
  const show = (active: string, extra: Partial<BrowserAccountsRecord>): boolean => {
    const record = readBrowserAccounts();
    const {
      returnTo: _back,
      signInAs: _wait,
      replacing: _from,
      addingCleared: _cleared,
      ...rest
    } = record;
    if (!writeBrowserAccounts({ ...rest, ...extra, active })) return false;
    reload();
    return true;
  };
  return {
    kind: "browser",
    getState: store.get,
    subscribe: store.subscribe,
    // A sign-in with the address filled in, after the reload into that account's
    // data, so the sign-out it takes runs no cleanup here (finding 15).
    switchTo: async (accountId) => {
      const record = readBrowserAccounts();
      // Today's owner and "Back" are known before their first sign-in here.
      const known =
        accountId === record.legacy ||
        accountId === record.returnTo ||
        record.accounts.some((account) => account.userId === accountId);
      if (!known) return "not-found";
      if (accountId === currentTabAccount()) return "ok";
      const from = claimed === null || claimed === accountId ? {} : { replacing: claimed };
      return show(accountId, { signInAs: accountId, ...from }) ? "ok" : "failed";
    },
    add: async () => {
      const record = readBrowserAccounts();
      if (record.accounts.length >= MAX_BROWSER_ACCOUNTS) return "full";
      const tab = currentTabAccount();
      const back = tab === ADDING_ACCOUNT ? (record.returnTo ?? null) : tab;
      // No session here: nothing is inherited, so a sign-in as "Back" is a choice.
      const cleared = claimed === null ? { addingCleared: true as const } : {};
      return show(ADDING_ACCOUNT, { returnTo: back, ...cleared }) ? "ok" : "failed";
    },
    signOut: signOutSession,
    remove: async (accountId) => {
      const record = readBrowserAccounts();
      writeBrowserAccounts({
        ...record,
        accounts: record.accounts.filter((account) => account.userId !== accountId),
      });
      if (accountId === currentTabAccount()) await signOutSession();
      refresh();
    },
    signOutAll: signOutSession,
    claim: async (profile) => {
      const record = readBrowserAccounts();
      const { claim, next } = claimBrowserAccount(record, currentTabAccount(), profile);
      const binds = record.legacy === null && next.legacy !== null;
      // A move that could not be recorded would reload into this same tab again
      // and again; an owner that could not be recorded would go to the next account.
      if (!writeBrowserAccounts(next) && (claim.status === "moving" || binds)) {
        return { status: "separate", reason: "unsaved" };
      }
      if (binds) bindTabAccount(profile.userId);
      if (claim.status === "ok") claimed = profile.userId;
      if (claim.status === "moving") reload();
      refresh();
      return claim;
    },
    signedOut: () => {
      claimed = null;
      refresh();
    },
    nobodySignedIn: () => {
      const record = readBrowserAccounts();
      if (!tabAccountIsCurrent()) return;
      if (record.active === ADDING_ACCOUNT && record.addingCleared !== true) {
        writeBrowserAccounts({ ...record, addingCleared: true });
        return;
      }
      if (record.replacing === undefined) return;
      const { replacing: _gone, ...rest } = record;
      writeBrowserAccounts(rest);
    },
    // One tab's sign-out reaches the others through Clerk itself.
    onSignOut: () => () => {},
  };
}

let instance: AccountSwitcher | null | undefined;

/**
 * The window's switcher: null in a desktop build without the accounts bridge,
 * which keeps working as one account.
 */
export function getAccountSwitcher(): AccountSwitcher | null {
  if (instance !== undefined) return instance;
  if (typeof window === "undefined") return (instance = null);
  const bridge = window.desktopBridge;
  instance =
    bridge === undefined
      ? // Without Connect a browser has no sign-in to switch with. A page a
        // local server serves stays one account: its cookie opens that home
        // whoever signs in, so separate names would not keep accounts apart.
        hasCloudPublicConfig() && isHostedStaticApp()
        ? createBrowserAccountSwitcher()
        : null
      : bridge.accounts === undefined
        ? null
        : createDesktopAccountSwitcher(bridge.accounts);
  return instance;
}

const noSubscribe = () => () => {};
const emptyState = () => EMPTY_STATE;

export function useAccountSwitcherState(): AccountSwitcherState {
  const switcher = getAccountSwitcher();
  return useSyncExternalStore(
    switcher?.subscribe ?? noSubscribe,
    switcher?.getState ?? emptyState,
    emptyState,
  );
}
