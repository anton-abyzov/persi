import type { DesktopOpenAtLoginState } from "@specweave-studio/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Electron from "electron";

import * as DesktopLocalService from "../backend/DesktopLocalService.ts";
import { isDesktopOffscreenTest } from "../electron/DesktopOffscreen.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { resolveRunningAppBundle } from "../updates/macSwapInstall.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";

/**
 * Persi opens when the person signs in to their Mac (increment 2004). Without
 * an installed service the server is this app's child, so after a restart no
 * thread, routine or remote connection comes back until the app is open.
 *
 * It is a macOS login item (SMAppService.mainApp), which macOS lists under
 * Login Items, not a LaunchAgent: Launch Services opens the bundle once, and
 * the profile lock folds any other start into it.
 *
 * macOS cannot tell an opt-out from a first run. Measured on macOS 27.3, an
 * item the person removed in System Settings reads `not-found`, exactly like
 * an app that never registered. So the app records the bundle macOS confirmed
 * as enabled; once confirmed and no longer enabled means the person said no.
 */
export type LoginItemStatus = Electron.LoginItemSettings["status"];

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-open-at-login");

/** The macOS login item of this app; tests replace it. */
export const LoginItem = Context.Reference<{
  readonly status: () => LoginItemStatus;
  /** Electron reports a refusal only in its log, so callers read the status back. */
  readonly set: (openAtLogin: boolean) => void;
}>("@specweave-studio/desktop/app/openAtLogin/LoginItem", {
  defaultValue: () => ({
    status: () => Electron.app.getLoginItemSettings().status,
    set: (openAtLogin) => Electron.app.setLoginItemSettings({ openAtLogin }),
  }),
});

export type LoginItemTarget =
  | { readonly kind: "installed"; readonly bundle: string }
  /** A real Persi outside an Applications folder: a disk image, Downloads, a build folder. */
  | { readonly kind: "not-installed" }
  | { readonly kind: "unsupported" };

/**
 * The bundle macOS may open at sign-in. A login item opens the app with no
 * environment, so a run with its own STUDIO_HOME never registers: the sign-in
 * start would open the default profile instead.
 */
export function resolveLoginItemTarget(input: {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly homeDirectory: string;
  readonly usesDefaultHome: boolean;
  readonly offscreenTest: boolean;
}): LoginItemTarget {
  if (
    input.platform !== "darwin" ||
    !input.isPackaged ||
    !input.usesDefaultHome ||
    input.offscreenTest
  ) {
    return { kind: "unsupported" };
  }
  const bundle = resolveRunningAppBundle(input.execPath);
  if (bundle === null) return { kind: "unsupported" };
  return bundle.startsWith("/Applications/") ||
    bundle.startsWith(`${input.homeDirectory}/Applications/`)
    ? { kind: "installed", bundle }
    : { kind: "not-installed" };
}

export interface OpenAtLoginRecord {
  /** The person turned it off, in Persi or in System Settings. */
  readonly optedOut: boolean;
  /** The bundle macOS last reported as enabled. */
  readonly confirmedBundle: string | null;
}

export type OpenAtLoginPlan = "register" | "record-enabled" | "record-opt-out" | "leave";

/** What a start of the app does about its login item. */
export function planOpenAtLogin(input: {
  readonly status: LoginItemStatus;
  readonly bundle: string;
  readonly record: OpenAtLoginRecord;
}): OpenAtLoginPlan {
  const { status, bundle, record } = input;
  if (status === "enabled") {
    // Enabled after an opt-out: the person added it back in System Settings.
    return record.optedOut || record.confirmedBundle !== bundle ? "record-enabled" : "leave";
  }
  // The person or their organization switched it off in macOS; only they allow it again.
  if (status === "requires-approval" || record.optedOut) return "leave";
  // Also at another path: macOS reports a moved app and a removed item alike, and a person's
  // no outweighs a start that one switch brings back.
  return record.confirmedBundle === null ? "register" : "record-opt-out";
}

export function openAtLoginState(input: {
  readonly status: LoginItemStatus;
  readonly record: OpenAtLoginRecord;
}): DesktopOpenAtLoginState {
  if (input.status === "enabled") return "on";
  if (input.record.optedOut) return "off";
  if (input.status === "requires-approval") return "needs-approval";
  return input.record.confirmedBundle === null ? "failed" : "off";
}

const recordOf = (settings: DesktopAppSettings.DesktopSettings): OpenAtLoginRecord => ({
  optedOut: settings.openAtLogin === false,
  confirmedBundle: settings.openAtLoginBundle ?? null,
});

const currentTarget = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const localService = yield* DesktopLocalService.DesktopLocalService;
  return resolveLoginItemTarget({
    platform: environment.platform,
    isPackaged: environment.isPackaged,
    execPath: process.execPath,
    homeDirectory: environment.homeDirectory,
    usesDefaultHome: localService.usesDefaultHome,
    offscreenTest: isDesktopOffscreenTest(),
  });
});

/** Sets the item, then believes only what macOS reports back. */
const register = Effect.fn("desktop.openAtLogin.register")(function* (bundle: string) {
  const loginItem = yield* LoginItem;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  // Blocked in macOS: only the person can allow it there.
  if (loginItem.status() !== "requires-approval") loginItem.set(true);
  const status = loginItem.status();
  // An item waiting for approval is listed too, so removing it is an opt-out as well.
  const listed = status === "enabled" || status === "requires-approval";
  yield* settings.setOpenAtLogin({ optedOut: false, confirmedBundle: listed ? bundle : null });
  yield* status === "enabled"
    ? logInfo("Persi opens at sign-in", { bundle })
    : logWarning("macOS did not add Persi to its login items", { bundle, status });
});

/** At each start of the installed app, once its bundle has its final path. */
export const reconcileOpenAtLogin = Effect.fn("desktop.openAtLogin.reconcile")(function* (
  target: LoginItemTarget,
) {
  if (target.kind !== "installed") return;
  const { bundle } = target;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const status = (yield* LoginItem).status();
  const plan = planOpenAtLogin({ status, bundle, record: recordOf(yield* settings.get) });
  switch (plan) {
    case "leave":
      return;
    case "register":
      return yield* register(bundle);
    case "record-enabled":
      yield* settings.setOpenAtLogin({ optedOut: false, confirmedBundle: bundle });
      return;
    case "record-opt-out":
      yield* settings.setOpenAtLogin({ optedOut: true, confirmedBundle: null });
      yield* logInfo("Persi was removed from the macOS login items; it stays off", { status });
      return;
  }
});

const launchReconciled = Deferred.makeUnsafe<void>();

export const reconcileOpenAtLoginAtLaunch = Effect.suspend(() =>
  Effect.flatMap(currentTarget, reconcileOpenAtLogin),
).pipe(Effect.ensuring(Deferred.succeed(launchReconciled, undefined)));

/** The switch in Settings: reads the state, or changes it and reads it again. */
export const applyOpenAtLogin = Effect.fn("desktop.openAtLogin.apply")(function* (
  action: "read" | "on" | "off",
  target: LoginItemTarget,
): Effect.fn.Return<
  DesktopOpenAtLoginState | null,
  DesktopAppSettings.DesktopSettingsWriteError,
  DesktopAppSettings.DesktopAppSettings
> {
  if (target.kind === "unsupported") return null;
  if (target.kind === "not-installed") return "not-installed";
  const { bundle } = target;
  const loginItem = yield* LoginItem;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  if (action === "on") yield* register(bundle);
  if (action === "off") {
    loginItem.set(false);
    // Still enabled: macOS refused, so the switch must keep saying on.
    if (loginItem.status() !== "enabled") {
      yield* settings.setOpenAtLogin({ optedOut: true, confirmedBundle: null });
    }
  }
  return openAtLoginState({
    status: loginItem.status(),
    record: recordOf(yield* settings.get),
  });
});

/** Waits for the launch step first: before it, a first start would read as a refusal. */
export const applyOpenAtLoginHere = (action: "read" | "on" | "off") =>
  Effect.gen(function* () {
    const target = yield* currentTarget;
    // Only an installed app on the default home has that step; an extra account does not.
    if (target.kind === "installed") {
      yield* Deferred.await(launchReconciled).pipe(Effect.timeoutOption("30 seconds"));
    }
    return yield* applyOpenAtLogin(action, target);
  });
