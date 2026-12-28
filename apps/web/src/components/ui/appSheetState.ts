import { useSyncExternalStore } from "react";

/** Marks the popup of every AppSheet (Settings, Usage). */
export const APP_SHEET_SELECTOR = "[data-app-sheet]";

/**
 * Whether a sheet covers the app. The page underneath stays mounted, so its window
 * key listeners check this; the event path is not enough, because the sheet's own
 * menus and dialogs portal next to its popup, not inside it.
 */
export function isAppSheetOpen(doc: Document = document): boolean {
  return doc.querySelector(APP_SHEET_SELECTOR) !== null;
}

/**
 * Set on the root element while toasts sit over a sheet's nav: how far they reach up from the
 * window's bottom edge. AppSheet reads it by this name in a class.
 */
export const TOAST_ROOM_PROPERTY = "--sheet-toast-room";

let openSheets = 0;
const listeners = new Set<() => void>();
const changeOpenSheets = (by: 1 | -1) => {
  openSheets += by;
  for (const listener of listeners) listener();
};

/** Counts one sheet as open until the returned function runs. AppSheet calls it as an effect. */
export function trackOpenAppSheet(): () => void {
  changeOpenSheets(1);
  let closed = false;
  return () => {
    // A second call must not take another sheet's count away.
    if (closed) return;
    closed = true;
    changeOpenSheets(-1);
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Whether any sheet is open, for a component that must draw itself again when that changes. */
export function useAppSheetOpen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => openSheets > 0,
    () => false,
  );
}
