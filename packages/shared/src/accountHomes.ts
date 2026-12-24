// @effect-diagnostics nodeBuiltinImport:off -- Path rules shared by the desktop shell and the server, used before any runtime exists.
import * as NodePath from "node:path";

/**
 * Homes of the Persi accounts on one computer (2005). The first account keeps the home it
 * always had (the root); every other account's home is `<root>/accounts/<id>`.
 */
export const MAIN_ACCOUNT_ID = "main";
/** The folder of account homes, inside the root home. */
export const ACCOUNT_HOMES_DIRECTORY = "accounts";
/**
 * Marks every process an extra account's server starts, by inheritance. A process without it
 * belongs to the main account. Not a security boundary: any program of the user can set it.
 */
export const ACCOUNT_HOME_MARKER_ENV = "SPECWEAVE_STUDIO_HOME_ID";
/** What each home counts as its own provider sessions: `<root>/accounts/usage-owned/<id>.json`. */
export const ACCOUNT_USAGE_OWNED_DIRECTORY = "usage-owned";

const ACCOUNT_ID = /^[a-z0-9]{1,32}$/;
export const isAccountHomeId = (value: string): boolean =>
  ACCOUNT_ID.test(value) && value !== MAIN_ACCOUNT_ID;

export const accountHome = (root: string, id: string): string =>
  id === MAIN_ACCOUNT_ID ? root : NodePath.join(root, ACCOUNT_HOMES_DIRECTORY, id);

/** Which account a home belongs to, and the root home it hangs under. */
export function accountOfHome(baseDir: string): { readonly id: string; readonly root: string } {
  const home = NodePath.resolve(baseDir);
  const id = NodePath.basename(home);
  const folder = NodePath.dirname(home);
  if (NodePath.basename(folder) === ACCOUNT_HOMES_DIRECTORY && isAccountHomeId(id)) {
    return { id, root: NodePath.dirname(folder) };
  }
  return { id: MAIN_ACCOUNT_ID, root: home };
}

/** The desktop app's account list. Only the main account's app process writes it. */
export const accountListPath = (root: string): string =>
  NodePath.join(root, "userdata", "accounts.json");

export interface AccountListItem {
  readonly id: string;
  readonly name: string | null;
  readonly email: string | null;
  /** Taken off the app's menu; its home and data stay, for when the account comes back. */
  readonly removed?: true;
  /** An "Add account" nobody has signed in to yet. */
  readonly adding?: true;
}

/** The accounts a server may name in its reports. Unreadable content gives an empty list. */
export function readAccountList(json: string): ReadonlyArray<AccountListItem> {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return [];
  }
  const entries = (value as { readonly entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) return [];
  const text = (field: unknown) => (typeof field === "string" && field !== "" ? field : null);
  return (entries as ReadonlyArray<unknown>).flatMap((raw) => {
    if (typeof raw !== "object" || raw === null) return [];
    const { id, profile, removed } = raw as Record<string, unknown>;
    if (typeof id !== "string" || !(id === MAIN_ACCOUNT_ID || isAccountHomeId(id))) return [];
    const claimed = typeof profile === "object" && profile !== null;
    const fields = (claimed ? profile : {}) as Record<string, unknown>;
    return [
      {
        id,
        name: text(fields.name),
        email: text(fields.email),
        ...(removed === true ? { removed: true as const } : {}),
        ...(!claimed && id !== MAIN_ACCOUNT_ID ? { adding: true as const } : {}),
      },
    ];
  });
}
