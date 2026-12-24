/**
 * Which Persi account a browser tab's local data belongs to (2005, AC-08). A
 * browser remembers several accounts; each one's saved machines, cached chats
 * and drafts live under names that carry its user id. The account that used
 * this browser before 2005 keeps today's names, so nothing moves.
 *
 * The names are fixed once, when the page loads, and never re-read: a tab that
 * is about to reload into another account still writes into its own (finding
 * 58). Desktop windows never use this: each account has a process of its own.
 */

/** Remembered accounts and the one this browser shows. Never a token. */
export const BROWSER_ACCOUNTS_KEY = "specwithcode.accounts.v1";
/** 1434's record of who saved each machine; its `lastAccount` owned today's names. */
export const LEGACY_MACHINE_OWNERS_KEY = "specwithcode.connect.machine-owners.v1";
/** The Connect session record under today's name, the fallback owner. */
export const LEGACY_SESSION_RECORD_KEY = "specwithcode.connect.session-record";
/** The data of a tab opened by "Add account", before anyone signs in to it. */
export const ADDING_ACCOUNT = "+adding";
export const MAX_BROWSER_ACCOUNTS = 5;

export interface RememberedAccount {
  readonly userId: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly imageUrl: string | null;
}

export interface BrowserAccountsRecord {
  /** The account whose data this browser shows, `ADDING_ACCOUNT`, or null before any. */
  readonly active: string | null;
  /** The account today's names belong to; null until one is known. */
  readonly legacy: string | null;
  readonly accounts: ReadonlyArray<RememberedAccount>;
  /** While adding: the account "Back" returns to. */
  readonly returnTo?: string | null;
  /** A switch reloaded into this account and waits for its sign-in. */
  readonly signInAs?: string;
  /** While switching: the account whose session the switch inherited, signed out once. */
  readonly replacing?: string;
  /** While adding: the session that was there has been signed out. */
  readonly addingCleared?: true;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : (window.localStorage ?? null);
  } catch {
    return null;
  }
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

function legacyOwner(storage: StorageLike): string | null {
  try {
    const owners = JSON.parse(storage.getItem(LEGACY_MACHINE_OWNERS_KEY) ?? "null") as {
      readonly lastAccount?: unknown;
    } | null;
    const last = text(owners?.lastAccount);
    if (last !== null) return last;
    const record = JSON.parse(storage.getItem(LEGACY_SESSION_RECORD_KEY) ?? "null") as {
      readonly accountId?: unknown;
    } | null;
    return text(record?.accountId);
  } catch {
    return null;
  }
}

function parseRecord(raw: string | null): BrowserAccountsRecord | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (typeof value !== "object" || value === null) return null;
    const accounts = Array.isArray(value.accounts)
      ? value.accounts.flatMap((entry: unknown) => {
          const fields = (entry ?? {}) as Record<string, unknown>;
          const userId = text(fields.userId);
          return userId === null
            ? []
            : [
                {
                  userId,
                  name: text(fields.name),
                  email: text(fields.email),
                  imageUrl: text(fields.imageUrl),
                },
              ];
        })
      : [];
    const signInAs = text(value.signInAs);
    const replacing = text(value.replacing);
    return {
      active: text(value.active),
      legacy: text(value.legacy),
      accounts: accounts.slice(0, MAX_BROWSER_ACCOUNTS),
      ...(value.returnTo === undefined ? {} : { returnTo: text(value.returnTo) }),
      ...(signInAs === null ? {} : { signInAs }),
      ...(replacing === null ? {} : { replacing }),
      ...(value.addingCleared === true ? { addingCleared: true as const } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The record, made on the first load after the update. Today's names are bound
 * to 1434's `lastAccount`, else to the session record's account, before either
 * record is ever deleted (finding 4).
 */
export function readBrowserAccounts(storage: StorageLike | null = browserStorage()) {
  const none: BrowserAccountsRecord = { active: null, legacy: null, accounts: [] };
  if (storage === null) return none;
  let raw: string | null;
  try {
    raw = storage.getItem(BROWSER_ACCOUNTS_KEY);
  } catch {
    // Storage that refuses reads must not stop the page from loading.
    return none;
  }
  const stored = parseRecord(raw);
  if (stored !== null) return stored;
  const owner = legacyOwner(storage);
  const created: BrowserAccountsRecord = { active: owner, legacy: owner, accounts: [] };
  writeBrowserAccounts(created, storage);
  return created;
}

export function writeBrowserAccounts(
  record: BrowserAccountsRecord,
  storage: StorageLike | null = browserStorage(),
): boolean {
  try {
    storage?.setItem(BROWSER_ACCOUNTS_KEY, JSON.stringify(record));
    return storage !== null;
  } catch {
    return false;
  }
}

/** The suffix an account's names carry; empty for today's names. */
export function accountNameSuffix(record: BrowserAccountsRecord, account: string | null): string {
  if (account === null || account === record.legacy) return "";
  return `:account:${account === ADDING_ACCOUNT ? "adding" : account}`;
}

const isDesktopWindow = typeof window !== "undefined" && window.desktopBridge !== undefined;
const boot = isDesktopWindow ? null : readBrowserAccounts();

/** The account this tab loaded with: null in a desktop window or before any account. */
export const tabAccount: string | null = boot?.active ?? null;
const tabSuffix = boot === null ? "" : accountNameSuffix(boot, tabAccount);
let boundAccount = tabAccount;

/**
 * The account this tab's data belongs to. A tab that loaded before any account
 * takes the first one to sign in, which gets today's names this tab already
 * uses, without a reload.
 */
export function currentTabAccount(): string | null {
  return boundAccount;
}

/** The first account signed in to a fresh browser now owns this tab's names. */
export function bindTabAccount(account: string): void {
  if (boot !== null && boundAccount === null && tabSuffix === "") boundAccount = account;
}

/**
 * Whether this browser saved its record, and with it who owns today's names,
 * so 1434's record, which also says it, may go. Always true in a desktop window.
 */
export function browserOwnerSaved(storage: StorageLike | null = browserStorage()): boolean {
  if (boot === null) return true;
  return storage !== null && parseRecord(storage.getItem(BROWSER_ACCOUNTS_KEY)) !== null;
}

/** True when this tab uses today's names: always in a desktop window. */
export const tabUsesTodaysNames = tabSuffix === "";

/** A local storage key or database name of this tab's account. */
export function accountScopedName(name: string): string {
  return `${name}${tabSuffix}`;
}

/**
 * Whether this tab still shows the account the browser shows. A tab that is
 * not writes no shared record and runs no sign-out cleanup: it reloads.
 */
export function tabAccountIsCurrent(storage: StorageLike | null = browserStorage()): boolean {
  if (boot === null || storage === null) return true;
  return (parseRecord(storage.getItem(BROWSER_ACCOUNTS_KEY))?.active ?? null) === boundAccount;
}
