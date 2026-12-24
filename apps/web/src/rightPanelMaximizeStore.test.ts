import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useRightPanelMaximizeStore } from "./rightPanelMaximizeStore";

const store = () => useRightPanelMaximizeStore.getState();

describe("rightPanelMaximizeStore", () => {
  beforeEach(() => store().setMaximizedThreadKey(null));

  it("restores on Hand back only what the browser's Full size enlarged", () => {
    store().toggleBrowserFullSize("thread-1");
    store().restoreBrowserFullSize("thread-2");
    expect(store().maximizedThreadKey).toBe("thread-1");
    store().restoreBrowserFullSize("thread-1");
    expect(store().maximizedThreadKey).toBeNull();

    // Enlarged with the panel's own control: Hand back leaves it, Full size restores it.
    store().setMaximizedThreadKey((threadKey) => (threadKey === "thread-1" ? null : "thread-1"));
    store().restoreBrowserFullSize("thread-1");
    expect(store().maximizedThreadKey).toBe("thread-1");
    store().toggleBrowserFullSize("thread-1");
    expect(store().maximizedThreadKey).toBeNull();
  });
});
