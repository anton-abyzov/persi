// @effect-diagnostics nodeBuiltinImport:off -- small synchronous file store for the plain relay hub.
/**
 * Tabs held for a person's sign-in (1488), kept on disk so that a crash cannot
 * turn one into an ordinary tab. Tab and view ids only: no address, frame, key
 * or text.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface PersonHoldRecord {
  /** The Chrome profile install, `RelayProfile.personKey`. */
  readonly install: string;
  /** The Chrome session the tab id belongs to; null when the extension sent none. */
  readonly session: string | null;
  readonly tabId: number;
  readonly viewId: string;
  /** Kept from threads, but no longer proven to be the sign-in tab. */
  readonly unsure?: true;
  /** The person pressed Done: the tab is let go of, never closed. */
  readonly done?: true;
}

/** In this Chrome session, open tabs with an id above `above` may belong to this sign-in. */
export interface PersonAsideRecord {
  readonly install: string;
  /** Empty when the saved holds were lost, so no view is known. */
  readonly viewId: string;
  readonly session: string | null;
  readonly above: number;
}

export interface SavedPersonHolds {
  readonly holds: ReadonlyArray<PersonHoldRecord>;
  /**
   * Present once saved holds could not be read, so which tabs they named is not known: the
   * installs whose open tabs were set aside since. Any other install still has to be.
   */
  readonly lost?: ReadonlyArray<string>;
  /** Tabs that still have to be set aside, kept until it is done, whatever interrupts it. */
  readonly aside?: ReadonlyArray<PersonAsideRecord>;
}

export interface PersonHoldStore {
  /** Throws when holds were kept but cannot be read. */
  readonly load: () => SavedPersonHolds;
  /** Throws when the holds could not be kept. */
  readonly save: (saved: SavedPersonHolds) => void;
}

export const PERSON_HOLDS_FILE = "person-holds.json";

function parseHold(entry: unknown): PersonHoldRecord {
  const { install, session, tabId, viewId, unsure, done } = (entry ?? {}) as Record<
    string,
    unknown
  >;
  if (
    typeof install !== "string" ||
    typeof tabId !== "number" ||
    !Number.isInteger(tabId) ||
    typeof viewId !== "string"
  )
    throw new Error("A saved sign-in hold is damaged.");
  return {
    install,
    session: typeof session === "string" ? session : null,
    tabId,
    viewId,
    ...(unsure === true ? { unsure: true as const } : {}),
    ...(done === true ? { done: true as const } : {}),
  };
}

function parseAside(entry: unknown): PersonAsideRecord {
  const { install, viewId, session, above } = (entry ?? {}) as Record<string, unknown>;
  if (typeof install !== "string" || typeof viewId !== "string" || typeof above !== "number")
    throw new Error("A saved sign-in hold is damaged.");
  return { install, viewId, session: typeof session === "string" ? session : null, above };
}

export function filePersonHoldStore(dir: string): PersonHoldStore {
  const file = NodePath.join(dir, PERSON_HOLDS_FILE);
  return {
    load: () => {
      let text: string;
      try {
        text = NodeFS.readFileSync(file, "utf8");
      } catch (error) {
        // No sign-in was ever open. Any other failure is a file that cannot be read.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { holds: [] };
        throw error;
      }
      const saved = JSON.parse(text) as {
        holds?: unknown;
        lost?: unknown;
        aside?: unknown;
      } | null;
      const aside = saved?.aside ?? [];
      if (
        !Array.isArray(saved?.holds) ||
        (saved.lost !== undefined && !Array.isArray(saved.lost)) ||
        !Array.isArray(aside)
      )
        throw new Error("The saved sign-in holds are damaged.");
      return {
        holds: saved.holds.map(parseHold),
        ...(saved.lost === undefined ? {} : { lost: saved.lost.map(String) }),
        aside: aside.map(parseAside),
      };
    },
    save: (saved) => {
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Whole or not at all, also when the power goes: half a file would lose every hold.
      const fd = NodeFS.openSync(`${file}.tmp`, "w", 0o600);
      try {
        NodeFS.writeSync(fd, JSON.stringify(saved));
        NodeFS.fsyncSync(fd);
      } finally {
        NodeFS.closeSync(fd);
      }
      NodeFS.renameSync(`${file}.tmp`, file);
    },
  };
}

/** A CDP event or tab change in a tab held for a person, for its sign-in view only. */
export type HeldTabEvent =
  | {
      readonly kind: "cdp";
      readonly tabId: number;
      readonly method: string;
      readonly params: unknown;
    }
  | { readonly kind: "popup"; readonly tabId: number; readonly openerTabId: number }
  | { readonly kind: "removed"; readonly tabId: number }
  | { readonly kind: "detached"; readonly tabId: number }
  /**
   * The profile's extension connected again; its debugger sessions are gone.
   * `restored`: the hold came from disk, so its view died with the last service.
   * `sure`: false when the id may name another tab now (Chrome started anew).
   */
  | {
      readonly kind: "reconnected";
      readonly tabId: number;
      readonly restored: boolean;
      readonly sure: boolean;
      /** The person had pressed Done before the last service ended. */
      readonly done: boolean;
    };

export interface ListedTab {
  readonly id?: number;
  readonly openerTabId?: number;
}

/** Tabs that a held tab opened, however long the chain and in any order, openers first. */
export function popupsOf(held: ReadonlyMap<number, string>, tabs: ReadonlyArray<ListedTab>) {
  const popups = new Map<number, { readonly viewId: string; readonly openerTabId: number }>();
  for (let size = -1; size !== popups.size;) {
    size = popups.size;
    for (const { id, openerTabId } of tabs) {
      if (id === undefined || openerTabId === undefined || held.has(id) || popups.has(id)) continue;
      const viewId = held.get(openerTabId) ?? popups.get(openerTabId)?.viewId;
      if (viewId !== undefined) popups.set(id, { viewId, openerTabId });
    }
  }
  return popups;
}
