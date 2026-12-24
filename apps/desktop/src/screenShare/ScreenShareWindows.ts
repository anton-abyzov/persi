// @effect-diagnostics globalTimers:off -- The banner readiness bound is a plain timer in the main process.
/**
 * The two windows the viewed machine shows for screen sharing (1490): the
 * prompt and the banner. Both belong to the main process: frameless, always
 * on top, on every desktop, with one small preload and no bridge to anything
 * else. An answer counts only when it comes from that window's own frame.
 *
 * A click here is not approval by itself: `ScreenShareSessions` asks the
 * system to authenticate a person before anything is allowed.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off - one existence check of the app's own preload file.
import * as NodeFS from "node:fs";

import * as Electron from "electron";

import { createDesktopBrowserWindow } from "../electron/DesktopOffscreen.ts";
import { closeOnlyByOwner } from "../electron/ownerClosedWindows.ts";
import { SCREEN_SHARE_WINDOW_CHANNEL } from "../ipc/channels.ts";
import type { ScreenShareBannerView, ScreenSharePromptView } from "./screenShareSession.logic.ts";
import {
  bannerHtml,
  bannerPosition,
  parseWindowAction,
  promptHtml,
  promptSize,
  SCREEN_SHARE_BANNER_SIZE,
  type ScreenShareWords,
} from "./screenShareWindows.logic.ts";

export interface ScreenShareWindowHandlers {
  /** 1958: `unlock` is true only for Always allow with Can unlock ticked. */
  readonly answer: (sid: string, answer: "deny" | "once" | "always", unlock: boolean) => void;
  readonly stop: () => void;
  /** A banner went away without this code closing it. */
  readonly bannerLost: () => void;
  /** 2018: the displays changed under the banners, and new ones are being drawn. */
  readonly bannerMoved?: () => void;
}

/**
 * 1519 security review: how long a banner's page may take to say it is drawn with a working Stop.
 * Past it the banner counts as lost and the session ends; until then capture and control wait.
 */
export const BANNER_READY_MS = 5_000;

/** Displays that mirror each other are in one place, and share a banner. */
const placeOf = ({ bounds }: Electron.Display) => `${bounds.x}:${bounds.y}`;

/** The displays that get a banner. The narrowest of mirrored ones shows all of it, so it is the one. */
const bannerDisplays = (): ReadonlyArray<Electron.Display> => {
  const places = new Map<string, Electron.Display>();
  for (const display of Electron.screen
    .getAllDisplays()
    .toSorted((a, b) => a.workArea.width - b.workArea.width || a.id - b.id))
    if (!places.has(placeOf(display))) places.set(placeOf(display), display);
  return [...places.values()];
};

/** Changes when a banner drawn before may no longer be on the display it was drawn for. */
const layoutOf = (displays: ReadonlyArray<Electron.Display>): string =>
  displays
    .map((display) => `${display.id}:${placeOf(display)}:${display.bounds.width}`)
    .toSorted()
    .join(" ");

const dataUrl = (html: string) => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

const overEverything = (window: Electron.BrowserWindow) => {
  window.setAlwaysOnTop(true, "screen-saver");
  // Every desktop and over full-screen apps, without turning the app into an accessory.
  window.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
};

export class ScreenShareWindows {
  private prompt: Electron.BrowserWindow | undefined;
  private banners: Array<Electron.BrowserWindow> = [];
  /** The banners being replaced: they stay up until every one in `banners` is ready and on screen. */
  private retiring: Array<Electron.BrowserWindow> = [];
  private retireTimer: ReturnType<typeof setTimeout> | undefined;
  /** Banners whose own page said it is loaded with its Stop wired, and the wait for those that did not yet. */
  private readonly readiness = new Map<
    Electron.BrowserWindow,
    { ready: boolean; timer: ReturnType<typeof setTimeout> | undefined }
  >();
  private readyWaiters: Array<(ready: boolean) => void> = [];
  /** Which display each banner covers; none for one drawn before the displays changed. */
  private readonly displayOf = new Map<Electron.BrowserWindow, number>();
  /** The session the banners up now belong to (its viewer and start); another's never retire into it. */
  private owner: string | undefined;
  /** The banner's page while banners are up, for a display that arrives later. */
  private bannerUrl: string | undefined;
  /** 2018: how the displays were when `banners` were put up. */
  private layout = "";
  private layouts = 0;
  /** 2018: how many displays must have a banner; one more may be known elsewhere than here yet. */
  private displaysNeeded = 1;
  private readonly onMessage: (event: Electron.IpcMainEvent, message: unknown) => void;
  private readonly preload: string;
  private readonly handlers: ScreenShareWindowHandlers;
  private readonly words: ScreenShareWords | undefined;
  private readonly readyMs: number;
  private readonly settleMs: number;

  /**
   * `words`, 2018: a Linux machine's; a Mac's when absent. `settleMs`: how long after its page is
   * painted a banner may still not be on screen; the ones it replaces stay up that long.
   */
  constructor(
    preload: string,
    handlers: ScreenShareWindowHandlers,
    words?: ScreenShareWords,
    readyMs = BANNER_READY_MS,
    settleMs = 0,
  ) {
    this.readyMs = readyMs;
    this.settleMs = settleMs;
    this.preload = preload;
    this.handlers = handlers;
    this.words = words;
    this.onMessage = (event, message) => {
      const action = parseWindowAction(message);
      if (action === null) return;
      const from = (window: Electron.BrowserWindow | undefined) =>
        window !== undefined &&
        !window.isDestroyed() &&
        event.sender === window.webContents &&
        event.senderFrame === window.webContents.mainFrame;
      if (action.window === "prompt") {
        if (from(this.prompt))
          this.handlers.answer(action.sid, action.answer, action.unlock === true);
      } else if (action.action === "ready") {
        const window = this.banners.find(from);
        if (window !== undefined) this.markReady(window);
      } else if (this.banners.some(from) || this.retiring.some(from)) {
        this.handlers.stop();
      }
    };
    Electron.ipcMain.on(SCREEN_SHARE_WINDOW_CHANNEL, this.onMessage);
  }

  private webPreferences(): Electron.WebPreferences {
    return { preload: this.preload, sandbox: true, contextIsolation: true, nodeIntegration: false };
  }

  showPrompt(view: ScreenSharePromptView): void {
    let window = this.prompt;
    const size = promptSize(view.kind);
    if (window === undefined || window.isDestroyed()) {
      const area = Electron.screen.getPrimaryDisplay().workArea;
      window = createDesktopBrowserWindow({
        ...size,
        x: Math.round(area.x + (area.width - size.width) / 2),
        y: Math.round(area.y + area.height / 5),
        show: false,
        frame: false,
        transparent: true,
        backgroundColor: "#00000000",
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        title: "Screen sharing request",
        webPreferences: this.webPreferences(),
      });
      overEverything(window);
      // The code on it is for eyes at this machine: keep it out of screenshots and recordings.
      window.setContentProtection(true);
      const created = window;
      window.once("closed", () => {
        if (this.prompt === created) this.prompt = undefined;
      });
      this.prompt = window;
    } else {
      // 1958: one window shows both kinds, and the control prompt is taller.
      window.setSize(size.width, size.height);
    }
    const shown = window;
    void shown.loadURL(dataUrl(promptHtml(view, this.words))).then(
      () => {
        if (!shown.isDestroyed() && this.prompt === shown) shown.showInactive();
      },
      () => undefined,
    );
  }

  hidePrompt(): void {
    const window = this.prompt;
    this.prompt = undefined;
    if (window !== undefined && !window.isDestroyed()) window.destroy();
  }

  /**
   * A display came, went, moved, or began or stopped mirroring another while the screen is viewed.
   * The system may or may not have moved a banner along with its display, so all are drawn again.
   * The old ones stay, with their Stop, until the new ones are ready, but cover nothing.
   */
  private readonly onDisplaysChanged = (): void => {
    const html = this.bannerUrl;
    if (html === undefined) return;
    const layout = layoutOf(bannerDisplays());
    // None at all: there is nothing to see, and nowhere to put a banner.
    if (layout === "" || layout === this.layout) return;
    this.retire(true);
    try {
      this.addBanners(html);
    } catch {
      return this.handlers.bannerLost();
    }
    this.handlers.bannerMoved?.();
  };

  private listen(on: boolean): void {
    const { screen } = Electron;
    screen.removeListener("display-added", this.onDisplaysChanged);
    screen.removeListener("display-removed", this.onDisplaysChanged);
    screen.removeListener("display-metrics-changed", this.onDisplaysChanged);
    if (!on) return;
    screen.on("display-added", this.onDisplaysChanged);
    screen.on("display-removed", this.onDisplaysChanged);
    screen.on("display-metrics-changed", this.onDisplaysChanged);
  }

  /** Makes room for new banners. The ready ones stay up when `keep`; one that never got ready goes. */
  private retire(keep: boolean): void {
    // The wait starts again with the new ones: until then the last one seen on screen stays.
    clearTimeout(this.retireTimer);
    const up = [...this.retiring, ...this.banners];
    this.retiring = keep ? up.filter((window) => this.isReady(window)) : [];
    this.banners = [];
    this.destroy(up.filter((window) => !this.retiring.includes(window)));
  }

  /**
   * One banner per display, or per set of mirrored ones. False when none could be put up, or when the file
   * that carries its Stop button is missing: a banner that cannot stop is not one.
   * With fewer displays here than `displaysNeeded` they are not ready until the others arrive.
   */
  showBanner(view: ScreenShareBannerView, displaysNeeded = 1): boolean {
    this.displaysNeeded = displaysNeeded;
    if (!NodeFS.existsSync(this.preload)) {
      this.hideBanner();
      return false;
    }
    // The banners up now stay until the new ones are ready (1519 security review): a change of
    // wording never leaves the screen without a working Stop. One that never got ready goes now,
    // and so does every banner of another session: they never stand in for this one's.
    const owner = `${view.shortId}:${view.startedAt}`;
    const same = this.owner === owner;
    this.owner = owner;
    this.retire(same);
    const html = dataUrl(bannerHtml(view, this.words));
    try {
      this.addBanners(html);
    } catch {
      this.hideBanner();
      return false;
    }
    if (this.banners.length === 0 || !this.banners.every((window) => window.isVisible())) {
      this.hideBanner();
      return false;
    }
    this.bannerUrl = html;
    this.listen(true);
    return true;
  }

  /**
   * A banner is up whose page said it is ready: every current one, or, while they load, every
   * one they replace.
   */
  ready(): boolean {
    // Every display of the current set is covered: by its own ready banner, or, while that one
    // loads, by a ready one of this same session on that display. A display added since has none.
    return (
      this.banners.length >= this.displaysNeeded &&
      this.banners.every(
        (window) =>
          this.isReady(window) ||
          this.retiring.some(
            (old) => this.isReady(old) && this.displayOf.get(old) === this.displayOf.get(window),
          ),
      )
    );
  }

  /**
   * 2018: another number each time banners were drawn for changed displays. A frame allowed before
   * is then not sent, and the banners not being ready yet is no loss.
   */
  generation(): number {
    return this.layouts;
  }

  /** True once every banner last shown is ready; false when one is lost or they are taken down. */
  whenReady(): Promise<boolean> {
    if (this.banners.length === 0) return Promise.resolve(false);
    if (this.allReady()) return Promise.resolve(true);
    return new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  private allReady(): boolean {
    return (
      this.banners.length >= this.displaysNeeded &&
      this.banners.every((window) => this.isReady(window))
    );
  }

  private isReady(window: Electron.BrowserWindow): boolean {
    return this.readiness.get(window)?.ready === true && !window.isDestroyed();
  }

  private markReady(window: Electron.BrowserWindow): void {
    const state = this.readiness.get(window);
    if (state === undefined || state.ready) return;
    state.ready = true;
    clearTimeout(state.timer);
    if (!this.allReady()) return;
    // The new set is up and working: the one it replaces goes.
    clearTimeout(this.retireTimer);
    if (this.settleMs === 0) this.dropRetiring();
    else this.retireTimer = setTimeout(() => this.dropRetiring(), this.settleMs);
    this.settleWaiters(true);
  }

  private dropRetiring(): void {
    const retiring = this.retiring;
    this.retiring = [];
    this.destroy(retiring);
  }

  private settleWaiters(ready: boolean): void {
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const waiter of waiters) waiter(ready);
  }

  /** Takes windows down that are no longer in any list, so their closing is not a lost banner. */
  private destroy(windows: ReadonlyArray<Electron.BrowserWindow>): void {
    for (const window of windows) {
      const state = this.readiness.get(window);
      if (state !== undefined) clearTimeout(state.timer);
      this.readiness.delete(window);
      this.displayOf.delete(window);
      if (!window.isDestroyed()) window.destroy();
    }
  }

  private addBanners(html: string): void {
    const displays = bannerDisplays();
    const layout = layoutOf(displays);
    if (layout !== this.layout) {
      for (const old of this.retiring) this.displayOf.delete(old);
      this.layouts += 1;
    }
    this.layout = layout;
    for (const display of displays) this.addBanner(display, html);
  }

  private addBanner(display: Electron.Display, html: string): void {
    const window = createDesktopBrowserWindow({
      ...SCREEN_SHARE_BANNER_SIZE,
      ...bannerPosition(display.workArea, SCREEN_SHARE_BANNER_SIZE),
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      closable: false,
      focusable: false,
      skipTaskbar: true,
      title: "Screen sharing",
      webPreferences: this.webPreferences(),
    });
    overEverything(window);
    // The quit's `destroyAll` leaves it: `dispose` takes it down once control has ended.
    closeOnlyByOwner(window);
    this.banners.push(window);
    this.displayOf.set(window, display.id);
    const lost = () => {
      if (!this.banners.includes(window) && !this.retiring.includes(window)) return;
      this.settleWaiters(false);
      this.handlers.bannerLost();
    };
    // A page that never says it is ready is a banner that does not work.
    const timer = setTimeout(() => {
      if (!this.isReady(window)) lost();
    }, this.readyMs);
    this.readiness.set(window, { ready: false, timer });
    window.once("closed", lost);
    window.on("hide", lost);
    window.webContents.once("render-process-gone", lost);
    void window.loadURL(html).catch(lost);
    window.showInactive();
  }

  hideBanner(): void {
    this.bannerUrl = undefined;
    this.owner = undefined;
    this.listen(false);
    clearTimeout(this.retireTimer);
    const windows = [...this.banners, ...this.retiring];
    // Emptied first, so their closing is not taken for a lost banner.
    this.banners = [];
    this.retiring = [];
    this.destroy(windows);
    this.settleWaiters(false);
  }

  dispose(): void {
    Electron.ipcMain.removeListener(SCREEN_SHARE_WINDOW_CHANNEL, this.onMessage);
    this.hidePrompt();
    this.hideBanner();
  }
}
