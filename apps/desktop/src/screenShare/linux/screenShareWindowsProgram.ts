// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- A small program of its own, with no Effect runtime.
/**
 * The windows program (2018): the installed app started with
 * `--screen-share-windows --ozone-platform=x11`. `boot.ts` loads this bundle
 * instead of the app, so no lock, updater, backend, link handler or store of
 * the app is touched, and the banner works while the app is closed.
 *
 * X11 because a Wayland window cannot place itself or stay on top.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Electron from "electron";

import {
  resolveLinuxDesktopEntryName,
  resolveLinuxWmClass,
} from "../../app/linuxDesktopIdentity.ts";
import { ScreenShareWindows } from "../ScreenShareWindows.ts";
import { LINUX_SCREEN_SHARE_WORDS } from "../screenShareWindows.logic.ts";
import { BANNER_AFTER_SIGN_IN_MS } from "./desktopPrograms.ts";
import { openDesktopSocket } from "./desktopConnection.ts";
import { BANNER_SETTLE_MS, runWindowsProgram } from "./screenShareWindowsProgram.logic.ts";

/** Only this user can open it, and it goes with the program, or with the desktop session. */
const makePrivateFolder = (): string => {
  const name = "persi-screen-windows-";
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime !== undefined && NodePath.isAbsolute(runtime)) {
    try {
      return NodeFS.mkdtempSync(NodePath.join(runtime, name));
    } catch {
      // Falls through to the temporary folder.
    }
  }
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), name));
};

// An error ends the program, and with it the banner, instead of opening Electron's error dialog.
process.on("uncaughtException", () => Electron.app.exit(1));
process.on("unhandledRejection", () => Electron.app.exit(1));

const folder = makePrivateFolder();
Electron.app.setPath("userData", folder);
Electron.app.once("quit", () => {
  try {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  } catch {
    // It holds nothing of the person's.
  }
});
// Nothing here is worth a keyring, whose own dialog would open over the prompt.
Electron.app.commandLine.appendSwitch("password-store", "basic");
// GNOME names the windows after the installed app's menu entry, not after the package.
Electron.app.setDesktopName(resolveLinuxDesktopEntryName(false));
Electron.app.commandLine.appendSwitch("class", resolveLinuxWmClass(false));
// Between two prompts there is no window, and that is not the end.
Electron.app.on("window-all-closed", () => undefined);
// No reload, close or quit shortcut on the prompt.
Electron.Menu.setApplicationMenu(null);

void Electron.app.whenReady().then(() => {
  const finish = runWindowsProgram({
    stream: openDesktopSocket(),
    windows: (handlers) =>
      new ScreenShareWindows(
        NodePath.join(__dirname, "screen-share-preload.cjs"),
        handlers,
        LINUX_SCREEN_SHARE_WORDS,
        // The service has the shorter wait; a starting desktop may paint late.
        BANNER_AFTER_SIGN_IN_MS,
        BANNER_SETTLE_MS,
      ),
    after: (ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    quit: () => Electron.app.exit(0),
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, finish);
});
