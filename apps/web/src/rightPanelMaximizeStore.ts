import { create } from "zustand";

type ThreadKeyUpdate = string | null | ((threadKey: string | null) => string | null);

interface RightPanelMaximizeState {
  /** The thread whose right panel fills the thread area. One at a time. */
  readonly maximizedThreadKey: string | null;
  /** A browser tab's Full size button enlarged it, so Hand back restores it. */
  readonly byBrowser: boolean;
  /** The panel's own Maximize control and everything that restores the size. */
  readonly setMaximizedThreadKey: (update: ThreadKeyUpdate) => void;
  /** A browser tab's Full size button: enlarge, or restore whoever enlarged. */
  readonly toggleBrowserFullSize: (threadKey: string) => void;
  /** Hand back: restores the size only when Full size enlarged it. */
  readonly restoreBrowserFullSize: (threadKey: string) => void;
}

export const useRightPanelMaximizeStore = create<RightPanelMaximizeState>()((set) => ({
  maximizedThreadKey: null,
  byBrowser: false,
  setMaximizedThreadKey: (update) =>
    set((state) => ({
      maximizedThreadKey: typeof update === "function" ? update(state.maximizedThreadKey) : update,
      byBrowser: false,
    })),
  toggleBrowserFullSize: (threadKey) =>
    set((state) =>
      state.maximizedThreadKey === threadKey
        ? { maximizedThreadKey: null, byBrowser: false }
        : { maximizedThreadKey: threadKey, byBrowser: true },
    ),
  restoreBrowserFullSize: (threadKey) =>
    set((state) =>
      state.byBrowser && state.maximizedThreadKey === threadKey
        ? { maximizedThreadKey: null, byBrowser: false }
        : state,
    ),
}));
