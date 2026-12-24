// The rules of the account list, without I/O. An entry is one Persi account on this
// computer. `main` is the app process people always had, with its data; every other entry
// is a process of its own with its own home and profile. An entry belongs to the first
// account that signs in to it, for good, so two accounts never share data.

export const MAIN_ACCOUNT_ENTRY_ID = "main";
export const MAX_ACCOUNT_ENTRIES = 5;

export interface AccountProfile {
  readonly userId: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly imageUrl: string | null;
}

export interface AccountEntry {
  readonly id: string;
  /** Null until someone signs in. Only `main` and one entry being added may be null. */
  readonly profile: AccountProfile | null;
  readonly signedIn: boolean;
  /** Taken off the list. Kept so the same account finds its local home again. */
  readonly removed: boolean;
  /** Port of the entry's local server. Null for `main`, which picks its own. */
  readonly port: number | null;
}

export interface AccountEntries {
  readonly version: 1;
  readonly activeId: string;
  readonly entries: ReadonlyArray<AccountEntry>;
}

/** Where a signed-in account belongs. Tokens never move, so any answer but `ok` signs out. */
export type ClaimOutcome =
  | { readonly status: "ok" }
  /** The account has its own entry already. */
  | { readonly status: "elsewhere"; readonly accountId: string }
  /** This entry belongs to someone else and the account has no entry yet. */
  | { readonly status: "separate" };

const emptyEntry = (id: string): AccountEntry => ({
  id,
  profile: null,
  signedIn: false,
  removed: false,
  port: null,
});

export const initialAccountEntries: AccountEntries = {
  version: 1,
  activeId: MAIN_ACCOUNT_ENTRY_ID,
  entries: [emptyEntry(MAIN_ACCOUNT_ENTRY_ID)],
};

export const findEntry = (state: AccountEntries, id: string): AccountEntry | undefined =>
  state.entries.find((entry) => entry.id === id);

/** Accounts shown in the menu. `main` is always one of them: it holds this computer's data. */
export const listedEntries = (state: AccountEntries): ReadonlyArray<AccountEntry> =>
  state.entries.filter(
    (entry) => !entry.removed && (entry.id === MAIN_ACCOUNT_ENTRY_ID || entry.profile !== null),
  );

export const canAddEntry = (state: AccountEntries): boolean =>
  listedEntries(state).length < MAX_ACCOUNT_ENTRIES;

/** The entry of an "Add account" nobody finished. `main` is never offered. */
export const unclaimedEntry = (state: AccountEntries): AccountEntry | undefined =>
  state.entries.find((entry) => entry.id !== MAIN_ACCOUNT_ENTRY_ID && entry.profile === null);

const patchEntry = (
  state: AccountEntries,
  id: string,
  patch: Partial<Omit<AccountEntry, "id">>,
): AccountEntries => ({
  ...state,
  entries: state.entries.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
});

/**
 * Opens an entry nobody has signed in to, reusing one left by a cancelled add. Null at the
 * limit. `newId` is used only when a new entry is needed.
 */
export function addEntry(
  state: AccountEntries,
  newId: string,
): { readonly state: AccountEntries; readonly id: string } | null {
  if (!canAddEntry(state)) return null;
  const unclaimed = unclaimedEntry(state);
  if (unclaimed !== undefined) return { id: unclaimed.id, state };
  return { id: newId, state: { ...state, entries: [...state.entries, emptyEntry(newId)] } };
}

export const setEntryPort = (state: AccountEntries, id: string, port: number): AccountEntries =>
  patchEntry(state, id, { port });

/** Null when there is no such entry on the list. */
export function activateEntry(state: AccountEntries, id: string): AccountEntries | null {
  const entry = findEntry(state, id);
  if (entry === undefined || entry.removed) return null;
  return { ...state, activeId: id };
}

/**
 * Decides whether an entry may use a signed-in account. `previousOwner` is the user id the
 * data in `main` belonged to before entries existed: `main` waits for that account.
 */
export function claimEntry(
  state: AccountEntries,
  entryId: string,
  profile: AccountProfile,
  previousOwner: string | null = null,
): { readonly state: AccountEntries; readonly outcome: ClaimOutcome } {
  const entry = findEntry(state, entryId);
  if (entry === undefined) return { state, outcome: { status: "separate" } };
  const accept = () => ({
    state: patchEntry(state, entryId, { profile, signedIn: true, removed: false }),
    outcome: { status: "ok" } as const,
  });
  const owner = state.entries.find((candidate) => candidate.profile?.userId === profile.userId);
  if (owner !== undefined) {
    return owner.id === entryId
      ? accept()
      : { state, outcome: { status: "elsewhere", accountId: owner.id } };
  }
  if (entry.profile !== null) return { state, outcome: { status: "separate" } };
  if (
    entryId === MAIN_ACCOUNT_ENTRY_ID &&
    previousOwner !== null &&
    previousOwner !== profile.userId
  ) {
    const bound = { userId: previousOwner, name: null, email: null, imageUrl: null };
    return {
      state: patchEntry(state, entryId, { profile: bound, signedIn: false }),
      outcome: { status: "separate" },
    };
  }
  // An open "Add account" whose place a restored account took: a sign-in would make six.
  if (entryId !== MAIN_ACCOUNT_ENTRY_ID && !canAddEntry(state)) {
    return { state, outcome: { status: "separate" } };
  }
  return accept();
}

/**
 * Puts a removed account back on the list, signed out. Null at the limit. `from` is the entry
 * the account signed in to: when that is the open "Add account", it gives its place up.
 */
export function restoreEntry(
  state: AccountEntries,
  id: string,
  from?: string,
): AccountEntries | null {
  const entry = findEntry(state, id);
  if (entry === undefined) return null;
  if (!entry.removed) return state;
  // Any other open "Add account" keeps its place: its sign-in would go over the limit.
  const open = unclaimedEntry(state);
  const adding = open === undefined || open.id === from ? 0 : 1;
  return listedEntries(state).length + adding < MAX_ACCOUNT_ENTRIES
    ? patchEntry(state, id, { removed: false })
    : null;
}

export const signOutEntry = (state: AccountEntries, id: string): AccountEntries =>
  patchEntry(state, id, { signedIn: false });

/** Takes an account off the list. The last one stays. */
export function removeEntry(state: AccountEntries, id: string): AccountEntries {
  const next = patchEntry(state, id, { signedIn: false, removed: true });
  const listed = listedEntries(next);
  if (listed.length > 0 && state.activeId !== id) return next;
  const fallback = listed.find((entry) => entry.signedIn) ?? listed[0];
  if (fallback !== undefined) return { ...next, activeId: fallback.id };
  return state;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const ENTRY_ID = /^[a-z0-9]{1,32}$/;

/** Null when the document cannot be trusted; the caller must not overwrite it blindly. */
export function parseAccountEntries(json: string): AccountEntries | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { version, activeId, entries } = value as Record<string, unknown>;
  if (version !== 1 || typeof activeId !== "string" || !Array.isArray(entries)) return null;
  const parsed: Array<AccountEntry> = [];
  const userIds = new Set<string>();
  for (const raw of entries as ReadonlyArray<unknown>) {
    if (typeof raw !== "object" || raw === null) return null;
    const { id, profile, signedIn, removed, port } = raw as Record<string, unknown>;
    // The id becomes a folder and a session name.
    if (typeof id !== "string" || !ENTRY_ID.test(id) || parsed.some((entry) => entry.id === id))
      return null;
    let account: AccountProfile | null = null;
    if (typeof profile === "object" && profile !== null) {
      const fields = profile as Record<string, unknown>;
      if (typeof fields.userId !== "string" || userIds.has(fields.userId)) return null;
      userIds.add(fields.userId);
      account = {
        userId: fields.userId,
        name: text(fields.name),
        email: text(fields.email),
        imageUrl: text(fields.imageUrl),
      };
    }
    parsed.push({
      id,
      profile: account,
      signedIn: signedIn === true,
      removed: removed === true,
      port: typeof port === "number" && Number.isInteger(port) && port > 0 ? port : null,
    });
  }
  if (!parsed.some((entry) => entry.id === MAIN_ACCOUNT_ENTRY_ID)) return null;
  return {
    version: 1,
    activeId: parsed.some((entry) => entry.id === activeId) ? activeId : MAIN_ACCOUNT_ENTRY_ID,
    entries: parsed,
  };
}
