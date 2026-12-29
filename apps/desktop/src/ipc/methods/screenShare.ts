// @effect-diagnostics globalTimers:off globalDate:off nodeBuiltinImport:off globalFetchInEffect:off -- The session rules are plain classes driven by Electron events: their timers, clock, store file and one loopback request run outside any Effect fiber.
/**
 * Screen sharing on this machine (1490): builds the store, the session rules,
 * the capture, the windows and the link to this machine's own server, and
 * gives the app's window a few calls about them.
 *
 * The switch and the grants live only here, in the main process. The
 * calls reach the machine the app runs on and no other, turning on asks the
 * system to authenticate a person, and no call starts a session or returns a
 * picture: sessions start only from an approved device through the server.
 */
import {
  awayAppUpdate,
  awayLinuxServiceUpdate,
  getAwayReadiness,
} from "../../screenShare/screenShareAwayProbes.ts";
import * as DesktopUpdates from "../../updates/DesktopUpdates.ts";
import { postKeptNotification } from "../../updates/updateNotices.ts";
import { controllerForAttachedService } from "./serviceUpdates.ts";
import * as NodeFS from "node:fs";

import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  SCREEN_SHARE_HOST_PATH,
  ScreenShareAskAnswer,
  ScreenShareLocalState,
  ScreenShareOpenViewer,
  ScreenShareOpenViewerResult,
  ScreenSharePendingAsk,
  ScreenShareViewStart,
  ScreenShareViewStartResult,
  type ScreenShareHostLink,
  type ScreenShareViewerDevice,
} from "@specweave-studio/contracts";
import { currentScreenShareHostProof } from "@specweave-studio/shared/desktopBootstrapToken";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../../backend/DesktopLocalEnvironmentAuth.ts";
import { requestDesktopServiceTicket } from "../../backend/desktopServiceBearerRenewal.ts";
import * as DesktopLocalService from "../../backend/DesktopLocalService.ts";
import {
  DESKTOP_SERVICE_CREDENTIAL_FILE,
  isThisMachineServiceUrl,
  resolveDesktopOwnerProof,
} from "../../backend/desktopServiceCredential.ts";
import { DESKTOP_WINDOW_ROLE_ARGUMENT, getDesktopUrl } from "../../electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { currentPermissions } from "../../permissions/currentPermissions.ts";
import { ScreenShareSettingsClient } from "../../screenShare/linux/settingsClient.ts";
import { systemSettingsDeps } from "../../screenShare/linux/settingsClient.system.ts";
import { coalescedProbe } from "../../screenShare/coalescedProbe.ts";
import { PendingAskStore, setupAskNotice } from "../../screenShare/pendingAsk.ts";
import { makeScreenCapture, screenRecordingGranted } from "../../screenShare/ScreenCapture.ts";
import { ScreenCaptureKeys } from "../../screenShare/ScreenCaptureKeys.ts";
import { canCaptureKeys } from "../../screenShare/screenCaptureKeys.logic.ts";
import {
  makeScreenControlDeps,
  screenControlHelperPath,
} from "../../screenShare/ScreenControlDeps.ts";
import { ScreenShareHost, type HostSocket } from "../../screenShare/ScreenShareHost.ts";
import {
  parseReadinessNote,
  ScreenShareReadinessTracker,
} from "../../screenShare/screenShareReadiness.logic.ts";
import {
  sealScreenShareStore,
  unsealScreenShareStore,
  type ScreenShareKeyWrap,
} from "../../screenShare/screenShareSeal.ts";
import { ScreenShareSessions } from "../../screenShare/screenShareSession.logic.ts";
import { ScreenShareStore } from "../../screenShare/ScreenShareStore.ts";
import { appendReceipt, isKeptReceipt } from "../../screenShare/screenShareReceipt.ts";
import { screenShareUpdateQuitGuard } from "../../screenShare/screenShareUpdateQuit.ts";
import { ScreenShareWindows } from "../../screenShare/ScreenShareWindows.ts";
import { ScreenViewerWindows } from "../../screenShare/ScreenViewerWindows.ts";
import { screenShareHostAccess } from "../../screenShare/screenShareTakeBack.logic.ts";
import { screenViewing } from "../../screenShare/screenViewing.logic.ts";
import { ViewerPersonCheck } from "../../screenShare/viewerPersonCheck.ts";
import { viewerMenuShortcuts } from "../../screenShare/screenViewerKeys.logic.ts";
import { liveControlGate } from "../../window/liveControlGate.ts";
import {
  SCREEN_SHARE_CAPTURE_CHANNEL,
  SCREEN_SHARE_CAPTURE_EVENT,
  SCREEN_SHARE_GET_STATE_CHANNEL,
  SCREEN_SHARE_REMOVE_GRANT_CHANNEL,
  SCREEN_SHARE_SET_ENABLED_CHANNEL,
  SCREEN_SHARE_SET_LOGIN_CHANNEL,
  SCREEN_SHARE_SET_UNLOCK_CHANNEL,
  SCREEN_SHARE_BEGIN_VIEW_CHANNEL,
  SCREEN_SHARE_END_VIEWS_EVENT,
  SCREEN_SHARE_END_VIEW_CHANNEL,
  SCREEN_SHARE_NOTE_VIEW_CHANNEL,
  SCREEN_SHARE_OPEN_VIEWER_CHANNEL,
  SCREEN_SHARE_KEYS_TO_MACHINE_CHANNEL,
  SCREEN_SHARE_PENDING_ASK_CHANNEL,
  SCREEN_SHARE_PENDING_ASK_EVENT,
  SCREEN_SHARE_ASK_SHOWN_CHANNEL,
  SCREEN_SHARE_ANSWER_ASK_CHANNEL,
} from "../channels.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

/** How long the quit waits for a control helper to exit, and any rescue after it, before going on. */
const QUIT_CONTROL_WAIT_MS = 8_000;

export const SCREEN_SHARE_STORE_FILE = "screen-share.bin";
export const SCREEN_VIEWER_PLACES_FILE = "screen-viewer-windows.json";
/** The version on which this app last saw control allowed (1519): a hint at a stale switch. */
export const SCREEN_CONTROL_ALLOWED_FILE = "screen-control-allowed.json";
/** 2081: the unanswered ask to set up sharing here. It names an approved device; no secret. */
export const SCREEN_SHARE_PENDING_ASK_FILE = "screen-share-pending-ask.json";
/** What the app's window does when the person here opens a setup ask. */
export const OPEN_SCREEN_SHARE_SETTINGS_ACTION = "open-screen-share-settings";

export const SCREEN_SHARE_CONTROLLED_REFUSAL =
  "Someone is controlling this Mac's screen from another of your devices right now, so computer use is paused here. It resumes when they stop.";

export const SCREEN_SHARE_VIEWING_REFUSAL =
  "Persi is showing another machine's screen on this Mac right now, so computer use is paused here. It resumes when that view is closed.";

const NOT_HERE: ScreenShareLocalState = {
  supported: false,
  enabled: false,
  link: "connecting",
  screenRecording: false,
  storeHealthy: true,
  storeWritable: true,
  grants: [],
  audit: [],
  active: null,
};

/** The reason the system's dialog shows: one plain line, whatever a device is called. */
const dialogReason = (reason: string) =>
  reason
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);

/** Touch ID, Apple Watch or the account password, in the system's own dialog. */
const askPerson = (reason: string): Promise<boolean> =>
  Electron.systemPreferences.promptTouchID(dialogReason(reason)).then(
    () => true,
    () => false,
  );

const openSocket = (url: string): HostSocket => {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  let closed = false;
  const socket: HostSocket = {
    send: (data) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(typeof data === "string" ? data : new Uint8Array(data));
    },
    close: () => ws.close(),
    onOpen: null,
    onMessage: null,
    onClose: null,
  };
  const done = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    socket.onClose?.(code, reason);
  };
  ws.addEventListener("open", () => socket.onOpen?.());
  ws.addEventListener("message", (event) => {
    const data: unknown = event.data;
    if (typeof data === "string") socket.onMessage?.(data);
    else if (data instanceof ArrayBuffer) socket.onMessage?.(new Uint8Array(data));
  });
  ws.addEventListener("close", (event) => done(event.code, event.reason));
  ws.addEventListener("error", () => done(1006, ""));
  return socket;
};

/**
 * 2018: on Linux the screen service of the machine hosts, never this app. Settings here shows
 * what the service says and passes choices on; the service asks a person before it allows one.
 */
const installLinuxSettings = Effect.fn("desktop.ipc.installLinuxScreenShareSettings")(function* (
  ipc: DesktopIpc.DesktopIpc["Service"],
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const localService = yield* DesktopLocalService.DesktopLocalService;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const client = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new ScreenShareSettingsClient(
          systemSettingsDeps(
            (detail) =>
              void runPromise(
                Effect.logWarning("The screen service was not switched.", { detail }),
              ),
          ),
        ),
    ),
    (made) => Effect.sync(() => made.dispose()),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_GET_STATE_CHANNEL,
      payload: Schema.Undefined,
      result: ScreenShareLocalState,
      // 2101: with a device that may control, also whether this computer is ready to be left alone.
      handler: () =>
        Effect.gen(function* () {
          const current = yield* Effect.promise(() => client.getState());
          if (!current.controlGrants?.length) return current;
          const attached = Option.getOrUndefined(yield* localService.attached);
          const update = yield* updates.getState;
          const away = yield* Effect.promise(() =>
            getAwayReadiness(current, {
              platform: environment.platform,
              stateDir: attached
                ? (attached.stateDir ?? environment.path.join(attached.baseDir, "userdata"))
                : environment.stateDir,
              app: update,
            }),
          );
          const app = { ...awayAppUpdate(update), version: environment.appVersion };
          const service = awayLinuxServiceUpdate(
            app,
            environment.appVersion,
            attached !== undefined && DesktopLocalService.isInstalledService(attached)
              ? attached.descriptor.serverVersion
              : undefined,
          );
          return { ...current, away: { ...away, app, service } };
        }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_SET_ENABLED_CHANNEL,
      payload: Schema.Boolean,
      result: ScreenShareLocalState,
      handler: (enabled) => Effect.promise(() => client.setEnabled(enabled)),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_REMOVE_GRANT_CHANNEL,
      payload: Schema.String,
      result: ScreenShareLocalState,
      handler: (thumbprint) => Effect.promise(() => client.removeGrant(thumbprint)),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_SET_UNLOCK_CHANNEL,
      payload: Schema.Struct({ thumbprint: Schema.String, on: Schema.Boolean }),
      result: ScreenShareLocalState,
      handler: ({ thumbprint, on }) => Effect.promise(() => client.setUnlock(thumbprint, on)),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_SET_LOGIN_CHANNEL,
      payload: Schema.Struct({ thumbprint: Schema.String, on: Schema.Boolean }),
      result: ScreenShareLocalState,
      handler: ({ thumbprint, on }) => Effect.promise(() => client.setLogin(thumbprint, on)),
    }),
  );
});

export const installScreenShare = Effect.fn("desktop.ipc.installScreenShare")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;

  // Views of other machines (1519): counted per view, one per machine, each in a window of its own if asked.
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const electronShell = yield* ElectronShell.ElectronShell;
  const runWindowEffect = Effect.runPromiseWith(yield* Effect.context<never>());
  const viewerWindows = new ScreenViewerWindows({
    desktopUrl: getDesktopUrl(environment.isDevelopment),
    preloadPath: environment.preloadPath,
    platform: environment.platform,
    roleArgument: DESKTOP_WINDOW_ROLE_ARGUMENT,
    placesFile: environment.path.join(environment.stateDir, SCREEN_VIEWER_PLACES_FILE),
    registry: screenViewing,
    create: (options) =>
      runWindowEffect(electronWindow.create(options).pipe(Effect.orElseSucceed(() => null))),
    // A page window, as installed pages are: menu commands, SnapShot and the Dock keep going to app windows.
    register: (window) =>
      void runWindowEffect(electronWindow.registerSecondary(window, { role: "page" })),
    reveal: (window) => void runWindowEffect(electronWindow.reveal(window)),
    openExternal: (url) =>
      void runWindowEffect(electronShell.openExternal(url).pipe(Effect.ignore)),
    // 1884: checked again once the window exists, so an agent start meanwhile wins.
    // 2034: and while views are being closed for Jarvis, so a window being made cannot outlast it.
    blocked: () => liveControlGate.voiceAgentRunning || screenViewing.closing,
  });
  // 2034: Persi Jarvis starts here while this app shows another machine. Viewer windows close; a
  // view inside an app window is asked to end, and its page ends it as its End button would.
  screenViewing.closeWith((asked, left) => {
    viewerWindows.closeAll();
    for (const { owner, tokens } of asked) {
      const contents = Electron.webContents.fromId(owner);
      if (tokens.length > 0 && contents !== undefined && !contents.isDestroyed())
        contents.send(SCREEN_SHARE_END_VIEWS_EVENT, {
          tokens,
          // What is left of the one wait: closing the windows above used some of it.
          before: Date.now() + left(),
        });
    }
  });
  // A page that reloads or whose process ends loses its views; one that closes loses everything.
  const watched = new Set<number>();
  const watch = (contents: Electron.WebContents) => {
    const id = contents.id;
    if (watched.has(id)) return;
    watched.add(id);
    // On commit, not on start: a navigation that is abandoned leaves the old page and its views.
    contents.on("did-navigate", () => screenViewing.dropViews(id));
    contents.on("render-process-gone", () => screenViewing.dropViews(id));
    contents.once("destroyed", () => {
      watched.delete(id);
      screenViewing.release(id);
    });
  };
  // 2101: every open of another machine's screen asks for the person first. Only a Mac can.
  const personCheck =
    environment.platform === "darwin"
      ? new ViewerPersonCheck({
          ask: askPerson,
          holds: (owner, token) => screenViewing.holds(owner, token),
        })
      : null;
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_BEGIN_VIEW_CHANNEL,
      payload: ScreenShareViewStart,
      result: ScreenShareViewStartResult,
      handler: (input, event) =>
        Effect.promise(async () => {
          const contents =
            event === undefined ? undefined : Electron.webContents.fromId(event.sender.id);
          if (contents === undefined) return "invalid" as const;
          const owner = contents.id;
          const held = screenViewing.holds(owner, input.token);
          // 1884: Ask Persi captures this screen; another machine's picture stays off it.
          if ((liveControlGate.voiceAgentRunning || screenViewing.closing) && !held)
            return "busy" as const;
          watch(contents);
          // The receipt kept from the start: replaced by what the page notes as the view goes on.
          const seed =
            input.picture === undefined
              ? undefined
              : {
                  v: 1,
                  route: "unknown",
                  picture: input.picture,
                  seconds: 0,
                  frames: 0,
                  fps: 0,
                  controlled: false,
                  keys: 0,
                  keysBlocked: {},
                };
          const kept = seed !== undefined && isKeptReceipt(seed) ? seed : undefined;
          const begun = screenViewing.begin(
            owner,
            input.token,
            input.environmentId,
            personCheck === null ? kept : undefined,
          );
          if (begun.kind === "elsewhere") {
            viewerWindows.revealOwner(begun.owner);
            return "elsewhere" as const;
          }
          if (begun.kind !== "ok" || personCheck === null) return begun.kind;
          // The view is counted while the dialog is up: no second window opens the same machine.
          const machine = input.name?.trim() || "another machine";
          if (await personCheck.passes(owner, input.token, machine, held)) {
            // Only a view that opened leaves a receipt.
            if (!held && kept !== undefined) screenViewing.note(owner, input.token, kept);
            return "ok" as const;
          }
          // Nothing was opened, so nothing is kept of it.
          if (!personCheck.waits(owner, input.token)) screenViewing.end(owner, input.token);
          return "not_confirmed" as const;
        }),
    }),
  );
  // A view that goes away without ending (its window closed first) leaves its last noted receipt.
  screenViewing.keepReceipts((receipt) => void appendReceipt(environment.logDir, receipt));
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_NOTE_VIEW_CHANNEL,
      payload: Schema.Struct({ token: Schema.String, receipt: Schema.Unknown }),
      result: Schema.Void,
      handler: (input, event) =>
        Effect.sync(() => {
          if (event === undefined || !isKeptReceipt(input.receipt)) return;
          screenViewing.note(event.sender.id, input.token, input.receipt);
        }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_END_VIEW_CHANNEL,
      // 1519: the token alone, or the token with what the view measured.
      payload: Schema.Union([
        Schema.String,
        Schema.Struct({ token: Schema.String, receipt: Schema.Unknown }),
      ]),
      result: Schema.Void,
      handler: (input, event) =>
        Effect.sync(() => {
          if (event === undefined) return;
          const token = typeof input === "string" ? input : input.token;
          // Only a view this window began leaves a receipt: the final one, else the last noted.
          const held = screenViewing.holds(event.sender.id, token);
          const noted = screenViewing.end(event.sender.id, token);
          if (!held) return;
          if (typeof input !== "string" && appendReceipt(environment.logDir, input.receipt)) return;
          if (noted !== undefined) appendReceipt(environment.logDir, noted);
        }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_OPEN_VIEWER_CHANNEL,
      payload: ScreenShareOpenViewer,
      result: ScreenShareOpenViewerResult,
      handler: (input, event) =>
        event !== undefined && viewerWindows.owns(event.sender.id)
          ? Effect.succeed("invalid" as const)
          : // 1884: no new viewer window while Ask Persi captures this screen, or (2034) while
            // views close so it can start.
            liveControlGate.voiceAgentRunning || screenViewing.closing
            ? Effect.succeed("busy" as const)
            : Effect.promise(() => viewerWindows.open(input.environmentId, input.name)),
    }),
  );
  let captureOwner: {
    id: number;
    focus: string;
    token: string;
    heartbeat: number;
    helper: ScreenCaptureKeys;
  } | null = null;
  const endCapture = () => {
    captureOwner?.helper.stop();
    captureOwner = null;
  };
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_CAPTURE_CHANNEL,
      payload: Schema.Struct({
        token: Schema.String,
        focus: Schema.String,
        on: Schema.Boolean,
        heartbeat: Schema.Number,
      }),
      result: Schema.Void,
      // What this process can check, it checks: the caller is the main frame of a live app or
      // page window (`DesktopIpc.ts` `isAppWindowSender`, before every handler), that window is
      // a viewer window here, holds the view it names, has its shortcuts set aside (asked for
      // control, reset on navigation, a crash or close), is focused, and keeps renewing a short
      // lease. Whether the remote machine granted control and whether the picture has DOM focus
      // are known only to the viewer's page: its sealed channel ends in the renderer
      // (`apps/web/src/components/screenShare/screenShareClient.ts`), never here, so those two
      // rest on a trusted renderer (1519 security review, minor). The native tap's own
      // frontmost-process, secure-input and lease checks (`CaptureGate.swift`) are the fail-safe.
      handler: (lease, event) =>
        Effect.sync(() => {
          const id = event?.sender.id;
          if (id === undefined || environment.platform !== "darwin" || !viewerWindows.owns(id))
            return;
          const same =
            captureOwner?.id === id &&
            captureOwner.token === lease.token &&
            captureOwner.focus === lease.focus;
          if (!lease.on) {
            if (same) endCapture();
            return;
          }
          const contents = Electron.webContents.fromId(id);
          const win = contents && Electron.BrowserWindow.fromWebContents(contents);
          const eligible = (heartbeat: number) =>
            canCaptureKeys(
              {
                // A view this window holds, with its shortcuts aside: set only once control was
                // asked for, and reset on navigation, a crash or the window going away.
                live: screenViewing.holds(id, lease.token) && viewerMenuShortcuts.keysAway(id),
                keyWindow: !!win && !win.isDestroyed() && win.isFocused(),
                pictureFocused: lease.on,
                heartbeat,
              },
              Date.now(),
            );
          if (!contents || !win || !eligible(lease.heartbeat)) return;
          if (same && captureOwner) {
            captureOwner.heartbeat = lease.heartbeat;
            return;
          }
          endCapture();
          const deadline = () => {
            const owner = captureOwner;
            return owner?.focus === lease.focus && owner.id === id && eligible(owner.heartbeat)
              ? owner.heartbeat + 1000
              : null;
          };
          const helper = new ScreenCaptureKeys(
            screenControlHelperPath(environment),
            deadline,
            (message) => {
              if (!contents.isDestroyed())
                contents.send(SCREEN_SHARE_CAPTURE_EVENT, lease.focus, message);
              if (message.t === "disarmed" || message.t === "needsAccess")
                win.removeListener("blur", blurred);
            },
          );
          const blurred = () => helper.stop();
          win.once("blur", blurred);
          captureOwner = {
            id,
            token: lease.token,
            focus: lease.focus,
            heartbeat: lease.heartbeat,
            helper,
          };
        }),
    }),
  );
  yield* Effect.addFinalizer(() => Effect.sync(endCapture));
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_KEYS_TO_MACHINE_CHANNEL,
      payload: Schema.Boolean,
      result: Schema.Void,
      // While a viewer's keys go to the machine it controls, its own window's menu shortcuts
      // (Cmd+Q, Cmd+W, Cmd+H) stay quiet, so they reach that machine instead of acting here.
      // Only the asking window changes.
      handler: (on, event) =>
        Effect.sync(() => {
          if (event === undefined) return;
          const contents = Electron.webContents.fromId(event.sender.id);
          if (contents === undefined) return;
          viewerMenuShortcuts.set(
            {
              id: contents.id,
              isDestroyed: () => contents.isDestroyed(),
              setIgnoreMenuShortcuts: (ignore) => contents.setIgnoreMenuShortcuts(ignore),
              on: (name, listener) => {
                if (name === "did-navigate") contents.on(name, listener);
                else if (name === "destroyed") contents.on(name, listener);
                else contents.on(name, listener);
              },
              removeListener: (name, listener) => {
                if (name === "did-navigate") contents.removeListener(name, listener);
                else if (name === "destroyed") contents.removeListener(name, listener);
                else contents.removeListener(name, listener);
              },
            },
            on,
          );
        }),
    }),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => viewerWindows.closeAll()));

  if (environment.platform === "linux") {
    yield* installLinuxSettings(ipc);
    return;
  }
  if (environment.platform !== "darwin") {
    // Other systems cannot show their screen yet. The window still asks, and hears "not here".
    for (const channel of [
      SCREEN_SHARE_SET_ENABLED_CHANNEL,
      SCREEN_SHARE_REMOVE_GRANT_CHANNEL,
      SCREEN_SHARE_SET_UNLOCK_CHANNEL,
    ])
      yield* ipc.handle(
        DesktopIpc.makeIpcMethod({
          channel,
          payload: Schema.Unknown,
          result: ScreenShareLocalState,
          handler: () => Effect.succeed(NOT_HERE),
        }),
      );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: SCREEN_SHARE_GET_STATE_CHANNEL,
        payload: Schema.Undefined,
        result: ScreenShareLocalState,
        handler: () => Effect.succeed(NOT_HERE),
      }),
    );
    return;
  }

  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const localService = yield* DesktopLocalService.DesktopLocalService;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const wrap: ScreenShareKeyWrap = {
    available: () => Electron.safeStorage.isEncryptionAvailable(),
    wrap: (text) => Electron.safeStorage.encryptString(text),
    unwrap: (bytes) => Electron.safeStorage.decryptString(Buffer.from(bytes)),
  };
  const file = environment.path.join(environment.stateDir, SCREEN_SHARE_STORE_FILE);
  const store = new ScreenShareStore({
    read: () => {
      try {
        return NodeFS.readFileSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    backupUnreadable: (timestamp) =>
      NodeFS.copyFileSync(file, `${file}.unreadable-${timestamp}`, NodeFS.constants.COPYFILE_EXCL),
    write: (bytes) => {
      // A temporary file, then a rename: a crash never leaves half a store.
      const temporary = `${file}.${process.pid}.tmp`;
      NodeFS.writeFileSync(temporary, bytes, { mode: 0o600 });
      NodeFS.renameSync(temporary, file);
    },
    canSeal: () => {
      try {
        return wrap.available();
      } catch {
        return false;
      }
    },
    seal: (text) => sealScreenShareStore(wrap, text),
    unseal: (bytes) => unsealScreenShareStore(wrap, bytes),
    now: () => Date.now(),
  });
  if (!store.storeHealthy)
    yield* Effect.logWarning(
      "The screen sharing store could not be opened. Sharing is off and every device is asked again.",
    );

  /**
   * Where this machine's server is and what proves this app to it: the owner
   * proof for the installed service, or the host proof of the launch secret
   * for a backend this app started. The launch secret stays in this process:
   * the app's window holds the bootstrap token, which is another value and
   * proves nothing on this socket. Never sent off this machine.
   */
  const place = Effect.gen(function* () {
    const attached = yield* localService.attached;
    let httpBaseUrl: URL;
    let proof: string;
    if (Option.isSome(attached)) {
      httpBaseUrl = attached.value.httpBaseUrl;
      proof = yield* resolveDesktopOwnerProof({
        filePath: environment.path.join(environment.stateDir, DESKTOP_SERVICE_CREDENTIAL_FILE),
        key: attached.value.descriptor.environmentId,
        crypto: safeStorage,
      });
    } else {
      const primary = (yield* pool.list).find(
        (instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID,
      );
      const config = primary === undefined ? Option.none() : yield* primary.currentConfig;
      const secret = Option.getOrUndefined(config)?.bootstrap.desktopBootstrapSecret;
      if (Option.isNone(config) || secret === undefined) return null;
      httpBaseUrl = config.value.httpBaseUrl;
      proof = currentScreenShareHostProof(secret, yield* Clock.currentTimeMillis);
    }
    return isThisMachineServiceUrl(httpBaseUrl) ? { httpBaseUrl, proof } : null;
  });
  const proof = place.pipe(
    Effect.map((found) => found?.proof ?? null),
    Effect.orElseSucceed(() => null),
  );
  const target = Effect.gen(function* () {
    const found = yield* place;
    if (found === null) return null;
    const { httpBaseUrl } = found;
    const bearer = yield* localAuth.getBearerToken;
    const ticket = yield* Effect.tryPromise(() =>
      requestDesktopServiceTicket(httpBaseUrl, bearer, fetch),
    );
    if (ticket === null) {
      yield* localService.rejectBearerToken?.(bearer) ?? Effect.void;
      return null;
    }
    const url = new URL(SCREEN_SHARE_HOST_PATH, httpBaseUrl);
    url.protocol = httpBaseUrl.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("wsTicket", ticket);
    return { url: url.href, proof: found.proof };
  }).pipe(Effect.orElseSucceed(() => null));

  const capture = makeScreenCapture();
  const after = (ms: number, run: () => void) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  };
  // The three depend on each other; each reaches the others only when called.
  const windows: ScreenShareWindows = new ScreenShareWindows(
    environment.path.join(environment.dirname, "screen-share-preload.cjs"),
    {
      answer: (sid, answer, unlock) => void sessions.answerPrompt(sid, answer, unlock === true),
      stop: () => sessions.stop(),
      bannerLost: () => sessions.bannerLost(),
    },
  );
  const controlDeps = makeScreenControlDeps({
    isPackaged: environment.isPackaged,
    resourcesPath: environment.resourcesPath,
    rootDir: environment.rootDir,
    now: () => Date.now(),
  });
  const sessions: ScreenShareSessions = new ScreenShareSessions({
    store,
    platformSupported: true,
    screenRecording: screenRecordingGranted,
    now: () => Date.now(),
    after,
    send: (sid, payload) => host.send(sid, payload),
    close: (sid, reason) => host.close(sid, reason),
    authenticate: askPerson,
    prompt: { show: (view) => windows.showPrompt(view), hide: () => windows.hidePrompt() },
    banner: {
      show: (view) => windows.showBanner(view),
      hide: () => windows.hideBanner(),
      ready: () => windows.ready(),
      whenReady: () => windows.whenReady(),
    },
    capture: {
      ...capture,
      // Both only grow, so a change of either makes a look under way out of date.
      generation: () => (capture.generation?.() ?? 0) + windows.generation(),
    },
    changed: () => republish(),
    control: controlDeps,
    admitViewer: () => liveControlGate.admitViewer(),
    viewerBusy: () => liveControlGate.voiceAgentRunning,
  });
  const recordLink = (link: ScreenShareHostLink) => {
    if (link !== "refused" && link !== "replaced") return;
    const at = new Date().toISOString();
    store.recordAudit({
      id: `link-${at}`,
      at,
      label: "This machine's own app",
      shortId: "",
      mode: "view",
      outcome: "refused",
      reason: link === "refused" ? "host_refused" : "host_replaced",
      endedAt: at,
    });
  };
  // What this Mac still needs (1519): told to its own server with the status.
  const allowedFile = environment.path.join(environment.stateDir, SCREEN_CONTROL_ALLOWED_FILE);
  const readiness = new ScreenShareReadinessTracker({
    screenRecording: screenRecordingGranted,
    control: () => controlDeps.status(),
    controlList: controlDeps.list,
    version: environment.appVersion,
    readNote: () =>
      parseReadinessNote(
        NodeFS.existsSync(allowedFile) ? NodeFS.readFileSync(allowedFile, "utf8") : null,
      ),
    writeNote: (note) =>
      note === null
        ? NodeFS.rmSync(allowedFile, { force: true })
        : NodeFS.writeFileSync(allowedFile, JSON.stringify(note), { mode: 0o600 }),
    enabled: () => store.enabled,
    lostAfterUpdate: () =>
      notify(
        "Screen control needs you again",
        "Control from your devices worked before this update and macOS refuses it now. If you did not turn it off, open Screen sharing in Settings to fix it.",
      ),
    after,
    changed: () => republish(),
  });
  const openSettings = () =>
    void runPromise(
      desktopWindow
        // The main window: a viewer or the quick pop-up in front has no Settings to open.
        .dispatchMenuAction(OPEN_SCREEN_SHARE_SETTINGS_ACTION, { reveal: true, target: "main" })
        .pipe(Effect.ignoreCause),
    );
  const notify = (title: string, body: string, shortId?: string) =>
    postKeptNotification(
      { title, body: dialogReason(body), silent: true },
      openSettings,
      (error) =>
        void runPromise(
          Effect.logInfo("macOS did not show a screen sharing notification.", {
            error,
            ...(shortId === undefined ? {} : { device: shortId }),
          }),
        ),
    );
  // A setup ask from a person's device (1519): kept for the app's window until a person here
  // answers it (2081). It turns nothing on and grants nothing (1490 D-01).
  const askFile = environment.path.join(environment.stateDir, SCREEN_SHARE_PENDING_ASK_FILE);
  const asks = new PendingAskStore({
    read: () => (NodeFS.existsSync(askFile) ? NodeFS.readFileSync(askFile, "utf8") : null),
    write: (text) =>
      text === null
        ? NodeFS.rmSync(askFile, { force: true })
        : NodeFS.writeFileSync(askFile, text, { mode: 0o600 }),
    missing: () => {
      if (!store.enabled) return "off";
      if (!screenRecordingGranted()) return "screen_recording";
      const blocked = controlDeps.last();
      return blocked === undefined ? undefined : blocked === null ? null : "control";
    },
    controlList: controlDeps.list,
    ack: (id, answer) => host.ackSetup(id, answer),
    turnOn: () => turnSharing(true),
    changed: (ask) =>
      void runPromise(
        electronWindow.appWindows.pipe(
          Effect.map((appWindows) => {
            for (const window of appWindows) {
              // A window that is going away has nobody to show it to.
              try {
                if (!window.isDestroyed())
                  window.webContents.send(SCREEN_SHARE_PENDING_ASK_EVENT, ask);
              } catch {
                // Its page reads the ask again when it loads.
              }
            }
          }),
        ),
      ),
    now: () => Date.now(),
  });
  /** What the server and the windows are told when anything about sharing here changed. */
  const republish = () => {
    host.publishStatus();
    asks.refresh();
  };
  /** The switch, whichever control of this app's window a person pressed. */
  const turnSharing = (enabled: boolean) =>
    runPromise(
      Effect.promise(() => sessions.setEnabled(enabled)).pipe(
        Effect.tap((saved) =>
          Effect.logInfo("Screen sharing switch.", { asked: enabled, saved, now: store.enabled }),
        ),
      ),
    );
  const askedToSetUp = (device: ScreenShareViewerDevice, id: string) => {
    const { ack, fresh } = asks.received(device, id);
    asks.refresh();
    if (fresh) {
      notify("Set up screen sharing", setupAskNotice(device), device.shortId);
      void runPromise(
        Effect.logInfo("A device asked this Mac to set up screen sharing.", {
          device: device.shortId,
        }),
      );
    }
    return ack;
  };
  const host: ScreenShareHost = new ScreenShareHost({
    target: () => runPromise(target),
    proof: () => runPromise(proof),
    open: openSocket,
    after,
    sessions,
    onLink: recordLink,
    readiness: () => readiness.current(),
    onSetupRequest: askedToSetUp,
    access: screenShareHostAccess(store, (thumbprint, by) => sessions.removeGrant(thumbprint, by)),
    onAttached: () => asks.attached(),
  });

  // The app's own reading of Screen Recording holds until it restarts; a fresh process tells
  // whether it was allowed since, so Settings says "quit and reopen" instead of "not allowed".
  // One probe at a time, so an older answer never replaces a newer one, and a read asked for
  // while a probe runs gets a probe that starts after it, so a grant made meanwhile is seen.
  let recordingPending = false;
  const readRecordingPending = coalescedProbe(async () => {
    recordingPending =
      !screenRecordingGranted() &&
      (await currentPermissions().then(
        (fresh) => fresh.screenRecording,
        () => false,
      ));
  });
  const state = (): ScreenShareLocalState => {
    const pendingAsk = asks.current();
    return {
      ...(pendingAsk === null ? {} : { pendingAsk }),
      supported: sessions.status().supported,
      enabled: store.enabled,
      link: host.state,
      screenRecording: screenRecordingGranted(),
      ...(recordingPending && !screenRecordingGranted() ? { screenRecordingPending: true } : {}),
      storeHealthy: store.storeHealthy,
      storeWritable: store.storeWritable,
      grants: [...store.grants],
      controlGrants: [...store.controlGrants],
      unlockGrants: [...store.unlockGrants],
      ...(controlDeps.last() === undefined ? {} : { controlBlocked: controlDeps.last() ?? null }),
      controlList: controlDeps.list,
      controlWasAllowed: readiness.current()?.controlWasAllowed === true,
      audit: store.audit.toReversed(),
      active: sessions.active(),
    };
  };

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_GET_STATE_CHANNEL,
      payload: Schema.Undefined,
      result: ScreenShareLocalState,
      // Settings reads this every few seconds: whether control could work is checked fresh.
      handler: () =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Promise.all([readiness.check().catch(() => null), readRecordingPending()]),
          );
          const current = state();
          if (!current.controlGrants?.length) return current;
          const attached = Option.getOrUndefined(yield* localService.attached);
          const app = yield* updates.getState;
          const away = yield* Effect.promise(() =>
            getAwayReadiness(current, {
              platform: environment.platform,
              stateDir: attached
                ? (attached.stateDir ?? environment.path.join(attached.baseDir, "userdata"))
                : environment.stateDir,
              helper: controlDeps.lockScreen,
              loginItem: () =>
                environment.isPackaged && localService.usesDefaultHome
                  ? Electron.app.getLoginItemSettings().status
                  : undefined,
              app,
              service: () =>
                controllerForAttachedService(environment, attached ?? null).readState(),
            }),
          );
          return { ...current, away };
        }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_SET_ENABLED_CHANNEL,
      payload: Schema.Boolean,
      result: ScreenShareLocalState,
      handler: (enabled) => Effect.promise(() => turnSharing(enabled)).pipe(Effect.map(state)),
    }),
  );
  // 2081: the reminder of an unanswered ask. Read without the checks `getState` runs.
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_PENDING_ASK_CHANNEL,
      payload: Schema.Undefined,
      result: Schema.NullOr(ScreenSharePendingAsk),
      handler: () => Effect.sync(() => asks.refresh()),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_ASK_SHOWN_CHANNEL,
      payload: Schema.String,
      result: Schema.Void,
      handler: (id) => Effect.sync(() => asks.shown(id)),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_ANSWER_ASK_CHANNEL,
      payload: ScreenShareAskAnswer,
      result: Schema.NullOr(ScreenSharePendingAsk),
      handler: (answer) => Effect.promise(() => asks.answer(answer)),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_REMOVE_GRANT_CHANNEL,
      payload: Schema.String,
      result: ScreenShareLocalState,
      handler: (thumbprint) =>
        Effect.sync(() => {
          sessions.removeGrant(thumbprint);
          return state();
        }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SCREEN_SHARE_SET_UNLOCK_CHANNEL,
      payload: Schema.Struct({ thumbprint: Schema.String, on: Schema.Boolean }),
      result: ScreenShareLocalState,
      // 1958: the store is never written from here. The sessions ask for Touch ID or the password
      // to turn Can unlock on (the one dialog at a time every other choice shares) and not to turn
      // it off, and record the change in the session list.
      handler: ({ thumbprint, on }) =>
        Effect.promise(() => sessions.setUnlockGrant(thumbprint, on)).pipe(
          Effect.tap((saved) => Effect.logInfo("Screen sharing Can unlock.", { asked: on, saved })),
          Effect.map(state),
        ),
    }),
  );

  // 1519 security review: Electron's updater quits without this shutdown and waits on every
  // window, and the banner is one only its owner closes. So the install first stops new sessions
  // and waits for the control helper to be gone; the banner goes down only right before the quit.
  // A live session is never ended for an update, and a helper whose exit is not confirmed keeps
  // its banner: either leaves the install for later.
  const updateQuitGuard = screenShareUpdateQuitGuard({
    sessions,
    hideBanner: () => windows.hideBanner(),
    controlWaitMs: QUIT_CONTROL_WAIT_MS,
  });
  const desktopState = yield* DesktopState.DesktopState;
  yield* Effect.acquireRelease(
    Ref.update(desktopState.updateQuitGuards, (guards) => [...guards, updateQuitGuard]),
    () =>
      Ref.update(desktopState.updateQuitGuards, (guards) =>
        guards.filter((guard) => guard !== updateQuitGuard),
      ),
  );

  // A temporarily unavailable login keychain must not strand a previously enabled host.
  if (!store.storeHealthy) {
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        while (!store.storeHealthy) {
          yield* Effect.sleep("30 seconds");
          if (store.retryRead()) republish();
        }
      }),
    );
  }

  // 1884: the server hears "busy" as soon as Ask Persi starts, and idle again once it ended.
  yield* Effect.acquireRelease(
    Effect.sync(() => liveControlGate.onAgentChange(republish)),
    (stopAgentWatch) => Effect.sync(stopAgentWatch),
  );

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      readiness.start();
      host.start();
    }),
    () =>
      Effect.promise(async () => {
        readiness.stop();
        sessions.shutdown();
        // Long enough for the last word to reach the viewer, never a reason to hang the quit.
        await Promise.race([sessions.idle(), new Promise((resolve) => setTimeout(resolve, 500))]);
        // The banner stays until a control helper is gone (the quit's `destroyAll` leaves it). A
        // helper's exit is not waited on for ever: SIGKILL goes after a second, a rescue after an
        // abnormal exit gets a few seconds, and the quit goes on after that.
        await Promise.race([
          sessions.controlGone(),
          new Promise((resolve) => setTimeout(resolve, QUIT_CONTROL_WAIT_MS)),
        ]);
        host.stop();
        windows.dispose();
        capture.dispose();
      }),
  );
});
