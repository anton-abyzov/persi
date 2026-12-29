// @effect-diagnostics nodeBuiltinImport:off -- A fake window is a plain event emitter.
/**
 * 1519 security review (major 3): a banner counts only once its own page said it is loaded with
 * its Stop wired, a replaced banner stays until its replacement is ready, and a page that never
 * says so is a lost banner.
 */
import * as NodeEvents from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  listeners: [] as Array<(event: unknown, message: unknown) => void>,
  windows: [] as Array<unknown>,
  displays: [] as Array<unknown>,
  heard: {} as Record<string, () => void>,
}));

vi.mock("node:fs", () => ({ existsSync: () => true }));
vi.mock("electron", () => ({
  ipcMain: {
    on: (_channel: string, listener: (event: unknown, message: unknown) => void) =>
      mocks.listeners.push(listener),
    removeListener: () => {},
  },
  screen: {
    getAllDisplays: () => mocks.displays,
    getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1512, height: 944 } }),
    on: (name: string, listener: () => void) => {
      mocks.heard[name] = listener;
    },
    removeListener: () => {},
  },
}));
vi.mock("../electron/DesktopOffscreen.ts", () => ({
  createDesktopBrowserWindow: (options: Record<string, unknown>) => {
    const window = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter &
      Record<string, unknown>;
    let visible = false;
    let destroyed = false;
    const contents = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter &
      Record<string, unknown>;
    contents.mainFrame = { name: "main" };
    contents.setWindowOpenHandler = () => {};
    Object.assign(window, {
      webContents: contents,
      setAlwaysOnTop: () => {},
      setVisibleOnAllWorkspaces: () => {},
      setContentProtection: () => {},
      loadURL: () => Promise.resolve(),
      sizes: [] as Array<[number, number]>,
      setSize(width: number, height: number) {
        (this.sizes as Array<[number, number]>).push([width, height]);
      },
      showInactive: () => {
        visible = true;
      },
      isVisible: () => visible,
      isDestroyed: () => destroyed,
      destroy: () => {
        destroyed = true;
        visible = false;
      },
    });
    window.options = options;
    mocks.windows.push(window);
    return window;
  },
}));

import { BANNER_READY_MS, ScreenShareWindows } from "./ScreenShareWindows.ts";
import {
  SCREEN_SHARE_CONTROL_PROMPT_SIZE,
  SCREEN_SHARE_PROMPT_SIZE,
} from "./screenShareWindows.logic.ts";

const display = (id: number, x: number, width: number) => ({
  id,
  bounds: { x, y: 0, width, height: 982 },
  workArea: { x, y: 0, width, height: 944 },
});
beforeEach(() => {
  mocks.displays = [display(1, 0, 1512)];
});

type FakeWindow = NodeEvents.EventEmitter & {
  webContents: { mainFrame: unknown };
  isDestroyed: () => boolean;
};

const view = { label: "Work laptop", shortId: "Q4MX", startedAt: 0 };
/** Where the banners up now are, left to right. */
const spots = () =>
  mocks.windows
    .filter((window) => !(window as FakeWindow).isDestroyed())
    .map((window) => (window as { options: { x: number } }).options.x)
    .toSorted((a, b) => a - b);
const sayAll = () => {
  for (const window of mocks.windows) say(window as FakeWindow, "ready");
};
const say = (window: FakeWindow, action: "ready" | "stop", frame?: unknown) => {
  for (const listener of mocks.listeners)
    listener(
      { sender: window.webContents, senderFrame: frame ?? window.webContents.mainFrame },
      { window: "banner", action },
    );
};

describe("banner readiness", () => {
  let lost = 0;
  let stops = 0;
  let windows: ScreenShareWindows;
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.listeners.length = 0;
    mocks.windows.length = 0;
    lost = 0;
    stops = 0;
    windows = new ScreenShareWindows("/preload.js", {
      answer: () => {},
      stop: () => {
        stops += 1;
      },
      bannerLost: () => {
        lost += 1;
      },
    });
  });
  afterEach(() => {
    windows.dispose();
    vi.useRealTimers();
  });

  it("a visible banner is not ready until its own main frame says so", async () => {
    expect(windows.showBanner(view)).toBe(true);
    const banner = mocks.windows[0] as FakeWindow;
    expect(windows.ready()).toBe(false);
    let ready: boolean | undefined;
    void windows.whenReady().then((value) => {
      ready = value;
    });
    // A frame inside the page is not the page.
    say(banner, "ready", { name: "child" });
    await vi.advanceTimersByTimeAsync(0);
    expect(windows.ready()).toBe(false);
    expect(ready).toBeUndefined();
    say(banner, "ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(windows.ready()).toBe(true);
    expect(ready).toBe(true);
  });

  it("a replaced banner stays up, and its Stop works, until its replacement is ready", async () => {
    windows.showBanner(view);
    const viewing = mocks.windows[0] as FakeWindow;
    say(viewing, "ready");
    expect(windows.showBanner({ ...view, controlling: true })).toBe(true);
    const controlling = mocks.windows[1] as FakeWindow;
    expect(viewing.isDestroyed()).toBe(false);
    // The old banner is still a working one; the new one is not yet.
    expect(windows.ready()).toBe(true);
    say(viewing, "stop");
    expect(stops).toBe(1);
    let ready: boolean | undefined;
    void windows.whenReady().then((value) => {
      ready = value;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBeUndefined();
    say(controlling, "ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
    expect(viewing.isDestroyed()).toBe(true);
    expect(lost).toBe(0);
  });

  it("a page that never says it is ready is a lost banner", async () => {
    windows.showBanner(view);
    let ready: boolean | undefined;
    void windows.whenReady().then((value) => {
      ready = value;
    });
    await vi.advanceTimersByTimeAsync(BANNER_READY_MS - 1);
    expect(lost).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(lost).toBe(1);
    expect(ready).toBe(false);
    expect(windows.ready()).toBe(false);
  });

  it("taking the banner down settles a wait as not ready", async () => {
    windows.showBanner(view);
    const waiting = windows.whenReady();
    windows.hideBanner();
    await expect(waiting).resolves.toBe(false);
    expect(lost).toBe(0);
  });

  it("another session's banner never stands in while this one's loads (round 2)", () => {
    windows.showBanner(view);
    const first = mocks.windows[0] as FakeWindow;
    say(first, "ready");
    expect(windows.showBanner({ ...view, shortId: "Z9ZZ", startedAt: 1 })).toBe(true);
    expect(first.isDestroyed()).toBe(true);
    expect(windows.ready()).toBe(false);
  });

  it("a display added while a replacement loads is not covered by the old banner (round 2)", () => {
    windows.showBanner(view);
    say(mocks.windows[0] as FakeWindow, "ready");
    windows.showBanner({ ...view, controlling: true });
    // The same session's old banner covers its display meanwhile.
    expect(windows.ready()).toBe(true);
    mocks.displays.push(display(2, 1512, 2560));
    mocks.heard["display-added"]?.();
    expect(windows.ready()).toBe(false);
    // Both are drawn again: the one under way may have been moved by the system.
    expect((mocks.windows[1] as FakeWindow).isDestroyed()).toBe(true);
    say(mocks.windows[2] as FakeWindow, "ready");
    expect(windows.ready()).toBe(false);
    say(mocks.windows[3] as FakeWindow, "ready");
    expect(windows.ready()).toBe(true);
    expect(spots()).toEqual([446, 2482]);
  });
});

describe("a banner painted but not on screen yet (2018, Linux)", () => {
  const SETTLE_MS = 1_500;
  let lost = 0;
  let windows: ScreenShareWindows;
  const at = (index: number) => mocks.windows[index] as FakeWindow;
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.listeners.length = 0;
    mocks.windows.length = 0;
    lost = 0;
    const handlers = {
      answer: () => {},
      stop: () => {},
      bannerLost: () => {
        lost += 1;
      },
    };
    windows = new ScreenShareWindows(
      "/preload.js",
      handlers,
      undefined,
      BANNER_READY_MS,
      SETTLE_MS,
    );
    windows.showBanner(view);
    say(at(0), "ready");
  });
  afterEach(() => {
    windows.dispose();
    vi.useRealTimers();
  });

  it("leaves the one it replaces up until it had time to appear", () => {
    windows.showBanner({ ...view, controlling: true });
    say(at(1), "ready");
    expect(windows.ready()).toBe(true);
    vi.advanceTimersByTime(SETTLE_MS - 1);
    expect(at(0).isDestroyed()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(at(0).isDestroyed()).toBe(true);
    expect(at(1).isDestroyed()).toBe(false);
    expect(lost).toBe(0);
  });

  it("keeps the last one on screen through two quick changes of wording", () => {
    windows.showBanner({ ...view, controlling: true });
    say(at(1), "ready");
    vi.advanceTimersByTime(SETTLE_MS - 100);
    windows.showBanner(view);
    // The wait of the one now replaced in turn ends nothing.
    vi.advanceTimersByTime(200);
    expect(at(0).isDestroyed()).toBe(false);
    say(at(2), "ready");
    vi.advanceTimersByTime(SETTLE_MS - 1);
    expect(at(0).isDestroyed()).toBe(false);
    vi.advanceTimersByTime(1);
    expect([0, 1, 2].map((index) => at(index).isDestroyed())).toEqual([true, true, false]);
  });

  it("takes every one down at once with the session, and for another one", () => {
    windows.showBanner({ ...view, controlling: true });
    say(at(1), "ready");
    windows.showBanner({ ...view, shortId: "Z9ZZ", startedAt: 1 });
    expect([0, 1].map((index) => at(index).isDestroyed())).toEqual([true, true]);
    say(at(2), "ready");
    windows.showBanner({ ...view, shortId: "Z9ZZ", startedAt: 1, controlling: true });
    say(at(3), "ready");
    windows.hideBanner();
    expect([2, 3].map((index) => at(index).isDestroyed())).toEqual([true, true]);
    vi.advanceTimersByTime(SETTLE_MS);
    expect(lost).toBe(0);
  });
});

describe("banners for displays known elsewhere first (2018)", () => {
  it("are not ready until each of that many displays has its own", async () => {
    vi.useFakeTimers();
    mocks.listeners.length = 0;
    mocks.windows.length = 0;
    const windows = new ScreenShareWindows("/preload.js", {
      answer: () => {},
      stop: () => {},
      bannerLost: () => {},
    });
    windows.showBanner(view, 2);
    let ready: boolean | undefined;
    void windows.whenReady().then((value) => {
      ready = value;
    });
    say(mocks.windows[0] as FakeWindow, "ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBeUndefined();
    expect(windows.ready()).toBe(false);
    mocks.displays.push(display(2, 1512, 2560));
    mocks.heard["display-added"]?.();
    say(mocks.windows[1] as FakeWindow, "ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBeUndefined();
    say(mocks.windows[2] as FakeWindow, "ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
    windows.dispose();
    vi.useRealTimers();
  });
});

describe("displays that mirror each other (2018)", () => {
  let windows: ScreenShareWindows;
  beforeEach(() => {
    mocks.listeners.length = 0;
    mocks.windows.length = 0;
    windows = new ScreenShareWindows("/preload.js", {
      answer: () => {},
      stop: () => {},
      bannerLost: () => {},
    });
  });
  afterEach(() => windows.dispose());

  const joined = () => [display(1, 0, 3840), display(2, 0, 1920)];
  const apart = () => [display(1, 0, 3840), display(2, 3840, 1920)];

  it("share one banner on the narrower, and get their own once they are apart", () => {
    mocks.displays = joined();
    windows.showBanner(view, 1);
    expect(spots()).toEqual([650]);
    sayAll();
    expect(windows.ready()).toBe(true);
    // The service hears that they are apart before Electron does.
    windows.showBanner(view, 2);
    sayAll();
    expect(windows.ready()).toBe(false);
    mocks.displays = apart();
    mocks.heard["display-metrics-changed"]?.();
    expect(windows.ready()).toBe(false);
    sayAll();
    expect(windows.ready()).toBe(true);
    // One on each, and none left where they were joined.
    expect(spots()).toEqual([1610, 4490]);
  });

  it("get their own on a Mac too, where nobody says how many are needed", () => {
    mocks.displays = joined();
    windows.showBanner(view);
    sayAll();
    mocks.displays = apart();
    mocks.heard["display-metrics-changed"]?.();
    expect(windows.ready()).toBe(false);
    sayAll();
    expect(windows.ready()).toBe(true);
    expect(spots()).toEqual([1610, 4490]);
  });

  it("go back to one banner that fits both, also when the service hears it first", () => {
    mocks.displays = apart();
    windows.showBanner(view, 2);
    sayAll();
    windows.showBanner(view, 1);
    sayAll();
    mocks.displays = joined();
    mocks.heard["display-metrics-changed"]?.();
    sayAll();
    expect(windows.ready()).toBe(true);
    expect(spots()).toEqual([650]);
  });

  it("a new main display that moves the first one leaves neither without a banner", () => {
    windows.showBanner(view);
    sayAll();
    mocks.displays = [display(1, 2560, 1512), display(2, 0, 2560)];
    mocks.heard["display-added"]?.();
    expect(windows.ready()).toBe(false);
    sayAll();
    expect(windows.ready()).toBe(true);
    expect(spots()).toEqual([970, 3006]);
  });

  it("one that left and came back gets a new banner; a change that moves nothing draws none", () => {
    mocks.displays = apart();
    windows.showBanner(view);
    sayAll();
    mocks.heard["display-metrics-changed"]?.();
    expect(mocks.windows).toHaveLength(2);
    mocks.displays = [display(1, 0, 3840)];
    mocks.heard["display-removed"]?.();
    sayAll();
    expect(spots()).toEqual([1610]);
    mocks.displays = [];
    mocks.heard["display-removed"]?.();
    expect(spots()).toEqual([1610]);
    mocks.displays = apart();
    mocks.heard["display-added"]?.();
    expect(windows.ready()).toBe(false);
    sayAll();
    expect(spots()).toEqual([1610, 4490]);
  });

  it("the old banner keeps its Stop but covers nothing after the displays changed", () => {
    windows.showBanner(view);
    sayAll();
    mocks.displays = [display(1, 1920, 1512)];
    mocks.heard["display-metrics-changed"]?.();
    expect((mocks.windows[0] as FakeWindow).isDestroyed()).toBe(false);
    windows.showBanner({ ...view, controlling: true });
    expect(windows.ready()).toBe(false);
  });

  it("tells a frame under way that the displays changed, not that only the wording did", () => {
    windows.showBanner(view);
    sayAll();
    const before = windows.generation();
    windows.showBanner({ ...view, controlling: true });
    mocks.heard["display-metrics-changed"]?.();
    expect(windows.generation()).toBe(before);
    mocks.displays = [display(1, 0, 1512), display(2, 1512, 2560)];
    mocks.heard["display-added"]?.();
    const added = windows.generation();
    expect(added).toBeGreaterThan(before);
    // Heard first by a change of wording, not by the display event.
    mocks.displays = [display(1, 0, 1512)];
    windows.showBanner(view);
    expect(windows.generation()).toBeGreaterThan(added);
  });
});

describe("the prompt window (1958)", () => {
  const SID = "0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9";
  const prompt = {
    sid: SID,
    label: "Work laptop",
    shortId: "7F3A",
    stage: "ask" as const,
    expiresAt: 1,
  };
  type PromptWindow = FakeWindow & {
    options: { width: number; height: number };
    sizes: Array<[number, number]>;
  };
  let answers: Array<[string, string, boolean]>;
  let windows: ScreenShareWindows;
  beforeEach(() => {
    mocks.listeners.length = 0;
    mocks.windows.length = 0;
    answers = [];
    windows = new ScreenShareWindows("/preload.js", {
      answer: (sid, answer, unlock) => answers.push([sid, answer, unlock]),
      stop: () => {},
      bannerLost: () => {},
    });
  });
  afterEach(() => windows.dispose());

  const send = (window: FakeWindow, message: unknown, frame?: unknown) => {
    for (const listener of mocks.listeners)
      listener(
        { sender: window.webContents, senderFrame: frame ?? window.webContents.mainFrame },
        message,
      );
  };

  it("opens at the size of the kind it shows, and resizes when reused for the other kind", () => {
    windows.showPrompt({ ...prompt, kind: "control" });
    const window = mocks.windows[0] as PromptWindow;
    expect(window.options).toMatchObject(SCREEN_SHARE_CONTROL_PROMPT_SIZE);
    windows.showPrompt(prompt);
    expect(mocks.windows).toHaveLength(1);
    expect(window.sizes.at(-1)).toEqual([
      SCREEN_SHARE_PROMPT_SIZE.width,
      SCREEN_SHARE_PROMPT_SIZE.height,
    ]);
    windows.showPrompt({ ...prompt, kind: "control" });
    expect(window.sizes.at(-1)).toEqual([
      SCREEN_SHARE_CONTROL_PROMPT_SIZE.width,
      SCREEN_SHARE_CONTROL_PROMPT_SIZE.height,
    ]);
  });

  it("passes Can unlock on with Always allow only, and only from the prompt's own frame", () => {
    windows.showPrompt({ ...prompt, kind: "control" });
    const window = mocks.windows[0] as PromptWindow;
    send(window, { window: "prompt", sid: SID, answer: "always", unlock: true });
    send(window, { window: "prompt", sid: SID, answer: "always" });
    send(window, { window: "prompt", sid: SID, answer: "deny", unlock: true });
    send(window, { window: "prompt", sid: SID, answer: "always", unlock: true }, { name: "child" });
    expect(answers).toEqual([
      [SID, "always", true],
      [SID, "always", false],
      [SID, "deny", false],
    ]);
  });
});
