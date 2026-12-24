import * as Electron from "electron";

import { isDesktopOffscreenTest } from "../electron/DesktopOffscreen.ts";
import type { AccountWindowPlacement } from "./hubProtocol.ts";
import { setAccountWindowsShown } from "./accountRole.ts";

/** Another account's window takes the exact place of this one, so a switch looks like one app. */
export function readPlacement(window: Electron.BrowserWindow): AccountWindowPlacement {
  const { x, y, width, height } = window.getNormalBounds();
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    maximized: window.isMaximized(),
    fullScreen: window.isFullScreen(),
  };
}

function place(window: Electron.BrowserWindow, placement: AccountWindowPlacement): void {
  const { x, y, width, height } = placement;
  if (window.isFullScreen()) return;
  if (window.isMaximized() && !placement.maximized) window.unmaximize();
  if (!placement.maximized || !window.isMaximized()) window.setBounds({ x, y, width, height });
  if (placement.maximized) window.maximize();
}

/** Shows and hides all windows of this process's account. */
export function makeAccountWindows(deps: {
  readonly platform: NodeJS.Platform;
  /** The main window first, then the project windows. */
  readonly appWindows: () => ReadonlyArray<Electron.BrowserWindow>;
  /** Opens the main window when it was closed; null while the app cannot open one yet. */
  readonly ensureMain: () => Promise<Electron.BrowserWindow | null>;
}) {
  let visibleBefore: ReadonlyArray<Electron.BrowserWindow> = [];
  let shown = true;

  return {
    async show(placement: AccountWindowPlacement | null): Promise<void> {
      shown = true;
      setAccountWindowsShown(true);
      // Tests run without a visible window; the state still changes.
      if (isDesktopOffscreenTest()) return;
      if (deps.platform === "darwin") Electron.app.setActivationPolicy("regular");
      const main = await deps.ensureMain();
      for (const window of visibleBefore) {
        if (window !== main && !window.isDestroyed()) window.showInactive();
      }
      visibleBefore = [];
      if (main === null || main.isDestroyed()) return;
      if (placement !== null) place(main, placement);
      if (main.isMinimized()) main.restore();
      main.show();
      if (deps.platform === "darwin") Electron.app.focus({ steal: true });
      main.focus();
      if (placement !== null && placement.fullScreen !== main.isFullScreen()) {
        main.setFullScreen(placement.fullScreen);
      }
    },
    hide(): void {
      shown = false;
      setAccountWindowsShown(false);
      if (isDesktopOffscreenTest()) return;
      const visible = deps.appWindows().filter((window) => window.isVisible());
      if (visible.length > 0) visibleBefore = visible;
      const finish = () => {
        if (shown || deps.platform !== "darwin") return;
        // Without a Dock icon until it is shown again: the Dock keeps one Persi.
        Electron.app.setActivationPolicy("accessory");
      };
      let leavingFullScreen = false;
      for (const window of visible) {
        if (deps.platform === "darwin" && window.isFullScreen()) {
          leavingFullScreen = true;
          // A hidden full-screen window would leave an empty black space behind.
          window.once("leave-full-screen", () => {
            if (!shown && !window.isDestroyed()) window.hide();
            finish();
          });
          window.setFullScreen(false);
        } else {
          window.hide();
        }
      }
      if (!leavingFullScreen) finish();
    },
  };
}
