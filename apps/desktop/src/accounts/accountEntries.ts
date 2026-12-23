// The rules of the account list, without I/O. An entry is one Persi account on this
// computer: a browser session, a stored sign-in, a machine list and a local home. It
// belongs to the first account that signs in to it, for good, so two accounts never
// share data. `main` is the data from before accounts existed.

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
}

export interface AccountEntries {
  readonly version: 1;
  readonly activeId: string;
  readonly entries: ReadonlyArray<AccountEntry>;
}

export type ClaimOutcome =
  | { readonly _tag: "ok" }
  /** The account belongs to another entry: its sign-in goes there and the window follows. */
  | { readonly _tag: "moved"; readonly toId: string }
  | { readonly _tag: "full" };

const emptyEntry = (id: string): AccountEntry => ({
  id,
  profile: null,
  signedIn: false,
  removed: false,
});

export const initialAccountEntries: AccountEntries = {
  version: 1,
  activeId: MAIN_ACCOUNT_ENTRY_ID,
  entries: [emptyEntry(MAIN_ACCOUNT_ENTRY_ID)],
};

export const findEntry = (state: AccountEntries, id: string): AccountEntry | undefined =>
  state.entries.find((entry) => entry.id === id);

/** Accounts shown in the menu. */
export const listedEntries = (state: AccountEntries): ReadonlyArray<AccountEntry> =>
  state.entries.filter((entry) => entry.profile !== null && !entry.removed);

export const canAddEntry = (state: AccountEntries): boolean =>
  listedEntries(state).length < MAX_ACCOUNT_ENTRIES;

const patchEntry = (
  state: AccountEntries,
  id: string,
  patch: Partial<Omit<AccountEntry, "id">>,
): AccountEntries => ({
  ...state,
  entries: state.entries.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
});

const isUnclaimed = (entry: AccountEntry) => entry.profile === null;

/**
 * Opens an entry nobody has signed in to, reusing one left by a cancelled add. Null at the
 * limit. `newId` is used only when a new entry is needed.
 */
export function addEntry(
  state: AccountEntries,
  newId: string,
): { readonly state: AccountEntries; readonly id: string } | null {
  if (!canAddEntry(state)) return null;
  const unclaimed = state.entries.find(isUnclaimed);
  const id = unclaimed?.id ?? newId;
  return {
    id,
    state: {
      ...state,
      activeId: id,
      entries: unclaimed ? state.entries : [...state.entries, emptyEntry(id)],
    },
  };
}

/** Null when there is no such entry on the list. */
export function switchEntry(state: AccountEntries, id: string): AccountEntries | null {
  const entry = findEntry(state, id);
  if (entry === undefined || entry.removed) return null;
  return { ...state, activeId: id };
}

/** Decides where a signed-in account belongs. Runs before the window uses that account. */
export function claimEntry(
  state: AccountEntries,
  entryId: string,
  profile: AccountProfile,
  newId: string,
): { readonly state: AccountEntries; readonly outcome: ClaimOutcome } {
  const entry = findEntry(state, entryId);
  const owner = state.entries.find((candidate) => candidate.profile?.userId === profile.userId);
  const settled = { profile, signedIn: true, removed: false };
  const moveTo = (next: AccountEntries, toId: string) => ({
    state: {
      // The window's own account, if it had one, no longer has a sign-in here.
      ...patchEntry(patchEntry(next, entryId, { signedIn: false }), toId, settled),
      activeId: toId,
    },
    outcome: { _tag: "moved", toId } as const,
  });

  if (owner !== undefined) {
    // Coming back from "removed" takes a place on the list again.
    if (owner.removed && !canAddEntry(state)) return { state, outcome: { _tag: "full" } };
    return owner.id === entryId
      ? { state: patchEntry(state, entryId, settled), outcome: { _tag: "ok" } }
      : moveTo(state, owner.id);
  }
  if (!canAddEntry(state)) return { state, outcome: { _tag: "full" } };
  if (entry !== undefined && isUnclaimed(entry)) {
    return { state: patchEntry(state, entryId, settled), outcome: { _tag: "ok" } };
  }
  const added = addEntry(state, newId);
  return added === null ? { state, outcome: { _tag: "full" } } : moveTo(added.state, added.id);
}

export const signOutEntry = (state: AccountEntries, id: string): AccountEntries =>
  patchEntry(state, id, { signedIn: false });

/** Takes an account off the list and says which entry the window shows next. */
export function removeEntry(state: AccountEntries, id: string): AccountEntries {
  const next = patchEntry(state, id, { signedIn: false, removed: true });
  if (state.activeId !== id) return next;
  const listed = listedEntries(next);
  const fallback = listed.find((entry) => entry.signedIn) ?? listed[0];
  if (fallback !== undefined) return { ...next, activeId: fallback.id };
  // Nobody is left: the same entry stays open, signed out, over its own local home.
  return { ...next, activeId: id };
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
    const { id, profile, signedIn, removed } = raw as Record<string, unknown>;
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
    parsed.push({ id, profile: account, signedIn: signedIn === true, removed: removed === true });
  }
  if (!parsed.some((entry) => entry.id === MAIN_ACCOUNT_ENTRY_ID)) return null;
  return {
    version: 1,
    activeId: parsed.some((entry) => entry.id === activeId) ? activeId : MAIN_ACCOUNT_ENTRY_ID,
    entries: parsed,
  };
}
