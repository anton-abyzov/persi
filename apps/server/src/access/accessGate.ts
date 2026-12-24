/**
 * The access gate in front of computer and device tools: what each subject is
 * called on the card, and asking only for what the thread may not use yet.
 *
 * @module accessGate
 */
import {
  type AccessRequestSubject,
  accessGrantKey,
  appBundleGrantKey,
  appFullName,
  type ComputerUseActionResult,
  ComputerUseToolError,
  type DeviceSummary,
} from "@specweave-studio/contracts";
import { isDeniedApp, isPersiBundleId } from "@specweave-studio/shared/liveAgent/protectedApps";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ComputerUseBroker from "../computerUse/ComputerUseBroker.ts";
import { thisMachineLabel } from "../environment/thisMachineLabel.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as AccessRequests from "./AccessRequests.ts";

export const APP_ACCESS_DETAIL = "See and control its windows";
export const DEVICE_ACCESS_DETAIL = "See its screen, tap, type and install apps";

/** How long an implicit card (raised by a tool, not request_access) waits. */
export const IMPLICIT_ACCESS_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * What agents are told when they aim input at Persi: the access card
 * is answered there, so an agent that could click in it could allow itself.
 */
export const SELF_CONTROL_REFUSAL =
  "Agents cannot click or type in Persi itself, so they cannot answer their own access requests.";

/**
 * Names the desktop app goes by: "Persi", stage builds such as "Persi
 * (Nightly)", and the earlier "SpecWithCode" and "SpecWeave Studio" builds,
 * which a machine still runs until it updates or the bundle renames itself
 * (see apps/desktop DesktopEnvironment, macBundleName and electron-launcher).
 */
const SELF_APP_NAME =
  /^(persi|specwithcode|specweave studio)(\s*\([^)]*\)|\s+(dev|nightly|alpha|beta|preview|desktop))?$/;

/** An app as the host read it from its process: its running name and its bundle id. */
export interface AppIdentity {
  readonly name: string;
  readonly bundleId: string;
}

/**
 * Whether an app is the app itself (Persi, under any name it has had), in
 * any of its builds: by its bundle id under any name, or by a name it goes
 * by. A wrong name match only refuses, so the name stays as a fallback.
 */
export function isSpecWithCodeApp(
  app: string | { readonly name: string; readonly bundleId?: string | undefined },
): boolean {
  const name = typeof app === "string" ? app : app.name;
  if (typeof app !== "string" && app.bundleId !== undefined && isPersiBundleId(app.bundleId)) {
    return true;
  }
  return SELF_APP_NAME.test(
    name
      .trim()
      .toLowerCase()
      .replace(/\.app$/, ""),
  );
}

/**
 * What the card calls an app: its running name, then its full name when that
 * differs and is plain text, "Code (Visual Studio Code)". The running name
 * comes first, so a long full name cannot push it out of view; an unsafe one
 * is dropped (`appFullName`). Persi under any name keeps the name that marks
 * it, so the self-control check refuses it.
 */
function appLabel(name: string, displayName: string | undefined): string {
  if (isSpecWithCodeApp(name)) return name;
  const full = appFullName(name, displayName);
  return full === undefined ? name : `${name} (${full})`;
}

/** The grant key of an app's bundle id; see the contract's `appBundleGrantKey`. */
export { appBundleGrantKey };

/** Whether two bundle ids are one; macOS ignores case. */
export const sameBundleId = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.trim().toLowerCase() === b.trim().toLowerCase();

/** What the card says an app grant allows, naming the bundle id it is kept under. */
export const appAccessDetail = (bundleId: string) => `${APP_ACCESS_DETAIL} (${bundleId})`;

/** An app name as normalized for sign-in and credential checks, with or without ".app". */
const plainAppName = (name: string) => name.trim().toLowerCase().replace(/\.app$/i, "");

/**
 * macOS sign-in, password and privacy-consent prompts: the lock screen, the
 * screen saver over it, administrator prompts, Touch ID sheets, and macOS
 * TCC/privacy consent dialogs. Only the owner answers these (2011): agents
 * never click, type or press keys in them, whatever the thread's mode or
 * grants, so a locked Mac or system consent sheet blocks control.
 */
const OWNER_SIGN_IN_NAMES: ReadonlySet<string> = new Set(
  [
    "loginwindow",
    "ScreenSaverEngine",
    "SecurityAgent",
    "coreautha",
    "coreauthd",
    "UserNotificationCenter",
  ].map(plainAppName),
);

const OWNER_SIGN_IN_BUNDLE_IDS: ReadonlySet<string> = new Set(
  [
    "com.apple.loginwindow",
    "com.apple.ScreenSaver.Engine",
    "com.apple.SecurityAgent",
    "com.apple.LocalAuthentication.UIAgent",
    "com.apple.CoreAuthUI",
    "com.apple.UserNotificationCenter",
  ].map((id) => id.toLowerCase()),
);

/** Whether an app is a macOS sign-in, password or consent prompt only the owner interacts with. */
export const isOwnerSignInApp = (
  app: string | { readonly name: string; readonly bundleId?: string | undefined },
): boolean => {
  if (typeof app !== "string") {
    if (app.bundleId !== undefined && OWNER_SIGN_IN_BUNDLE_IDS.has(app.bundleId.trim().toLowerCase()))
      return true;
    return OWNER_SIGN_IN_NAMES.has(plainAppName(app.name));
  }
  return OWNER_SIGN_IN_NAMES.has(plainAppName(app));
};

export const OWNER_SIGN_IN_REFUSAL =
  "This is a macOS sign-in or password prompt (or the Mac is locked). Only the owner types there: ask them to unlock or answer it on that Mac, then take a new screenshot.";

/**
 * Apps Full access does not cover, so the thread still asks on a card (2011
 * AC-02): password and authenticator managers, saved passwords, System
 * Settings (whose Privacy & Security panes stay the owner's), and device
 * simulators, mirroring and screen-sharing windows (whose device/remote grants
 * stay independent). Bundle ids also check `isDeniedApp` from `protectedApps`.
 */
const FULL_ACCESS_EXCLUDED_NAMES: ReadonlySet<string> = new Set(
  [
    "Keychain Access",
    "Passwords",
    "System Settings",
    "System Preferences",
    // Password & authenticator managers
    "1Password",
    "1Password 7",
    "Bitwarden",
    "LastPass",
    "Dashlane",
    "KeePassXC",
    "KeePassium",
    "Proton Pass",
    "ProtonPass",
    "Enpass",
    "NordPass",
    "Keeper",
    "Keeper Password Manager",
    "Strongbox",
    "RoboForm",
    "MacPass",
    "Secrets",
    "Buttercup",
    "mSecure",
    "SafeInCloud",
    "Sticky Password",
    "Passbolt",
    "Zoho Vault",
    "Vaultwarden",
    "AuthPass",
    "Authy",
    "Authy Desktop",
    "Google Authenticator",
    "Raivo",
    "2FAS",
    "Ente Auth",
    "Yubico Authenticator",
    "KeeWeb",
    "Elpass",
    "Password Safe",
    // Device simulators, mirroring & remote screen-sharing windows
    "Simulator",
    "iPhone Mirroring",
    "Screen Sharing",
    "Windows App",
    "Microsoft Remote Desktop",
    "TeamViewer",
    "AnyDesk",
    "VNC Viewer",
    "RealVNC Viewer",
    "Jump Desktop",
    "Parsec",
    "RustDesk",
    "Chrome Remote Desktop",
    "Android Emulator",
    "qemu-system-aarch64",
    "qemu-system-x86_64",
  ].map(plainAppName),
);

const FULL_ACCESS_EXCLUDED_BUNDLE_IDS: ReadonlySet<string> = new Set(
  [
    // Password & authenticator managers beyond DENYLIST_BUNDLE_IDS
    "ch.protonmail.pass",
    "me.proton.pass",
    "me.proton.pass.electron",
    "com.proton.pass",
    "in.sinew.Enpass-Desktop",
    "in.sinew.Enpass",
    "com.nordpass.macos.NordPass",
    "com.nordpass.NordPass",
    "com.keepersecurity.passwordmanager",
    "com.keepersecurity.keeper",
    "com.strongboxsafe.strongbox",
    "com.siber.roboform",
    "com.hicknhacksoftware.MacPass",
    "com.outercorner.secrets",
    "pw.buttercup.desktop",
    "com.keepassium.macos",
    "com.mseven.msecure",
    "com.safeincloud.SafeInCloud",
    "com.zoho.vault",
    "com.authy.desktop",
    "io.ente.auth",
    "com.yubico.yubioath",
    "net.antelle.keeweb",
    "com.elpass.Elpass",
    "com.pwsafe.pwsafe",
    // Device simulators, mirroring & remote screen-sharing windows
    "com.apple.iphonesimulator",
    "com.apple.CoreSimulator.SimulatorTrampoline",
    "com.apple.ScreenContinuity",
    "com.apple.ScreenSharing",
    "com.microsoft.rdc.macos",
    "com.teamviewer.TeamViewer",
    "com.philandro.anydesk",
    "com.realvnc.vncviewer",
    "com.p5sys.jump.mac.viewer",
    "tv.parsec.www",
    "com.carriez.rustdesk",
  ].map((id) => id.toLowerCase()),
);

/**
 * Matches unlisted, versioned or rebranded password managers by name or bundle
 * id (e.g. "1Password 8", "Proton Pass Beta", "My Password Manager") without
 * catching unrelated words such as "Compass".
 */
const PASSWORD_MANAGER_PATTERN =
  /(?:^|[\s._-])(?:password\s*manager|passwords|keychain|keepass|1password|bitwarden|lastpass|dashlane|proton\s*pass|protonpass|nordpass|enpass|macpass|roboform|strongbox|vaultwarden|passbolt|passvault|msecure|safeincloud|authpass|yubioath|authenticator)(?:$|[\s._-])/i;

const isExcludedBundleId = (bundleId: string): boolean => {
  const normalized = bundleId.trim().toLowerCase();
  return (
    isDeniedApp(normalized) ||
    FULL_ACCESS_EXCLUDED_BUNDLE_IDS.has(normalized) ||
    PASSWORD_MANAGER_PATTERN.test(normalized)
  );
};

const isExcludedAppName = (name: string): boolean => {
  const plain = plainAppName(name);
  return FULL_ACCESS_EXCLUDED_NAMES.has(plain) || PASSWORD_MANAGER_PATTERN.test(plain);
};

const bundleIdFromGrantKey = (key: string): string | undefined =>
  key.startsWith("app-bundle:") ? key.slice("app-bundle:".length) : undefined;

const legacyNameFromGrantKey = (key: string): string | undefined =>
  key.startsWith("app:") ? key.slice("app:".length) : undefined;

/**
 * Whether an app identity read from the Mac host is an ordinary app covered by
 * Full access: never Persi, never sign-in/lock-screen/consent prompts, never
 * password apps, System Settings, simulators or screen-sharing windows.
 */
export const fullAccessCoversApp = (app: AppIdentity): boolean =>
  !isExcludedBundleId(app.bundleId) &&
  !isOwnerSignInApp(app) &&
  !isSpecWithCodeApp(app) &&
  !isExcludedAppName(app.name);

/**
 * Whether the calling thread's Full access stands in for the person's Allow
 * on this subject: ordinary apps, which are always on this machine (the
 * desktop this server drives; `hostLabel` only names it). Devices, permissions
 * (Full Disk Access), System Settings, simulators, screen sharing and
 * credential apps keep their card.
 */
export const fullAccessCovers = (subject: AccessRequestSubject): boolean => {
  if (subject.kind !== "app") return false;
  const bundleId = bundleIdFromGrantKey(subject.key);
  if (
    bundleId !== undefined &&
    (isExcludedBundleId(bundleId) || isOwnerSignInApp({ name: "", bundleId }))
  ) {
    return false;
  }
  const legacyName = legacyNameFromGrantKey(subject.key);
  if (
    legacyName !== undefined &&
    (isExcludedAppName(legacyName) ||
      isOwnerSignInApp(legacyName) ||
      isSpecWithCodeApp(legacyName))
  ) {
    return false;
  }
  const labelBase = subject.label.replace(/\s*\([^)]*\)$/, "");
  return (
    !isExcludedAppName(subject.label) &&
    !isExcludedAppName(labelBase) &&
    !isOwnerSignInApp(subject.label) &&
    !isOwnerSignInApp(labelBase) &&
    !isSpecWithCodeApp(subject.label) &&
    !isSpecWithCodeApp(labelBase)
  );
};

/**
 * Whether the calling thread is in Full access right now, read from its own
 * record for each call and never from the credential or tool arguments
 * (2011): Full access with the Default interaction mode, a turn running, and
 * the calling provider still the one that runs it. A thread lowered since its
 * last call is asked again; anything that cannot be read counts as not.
 */
export const callerInFullAccess = (scope: {
  readonly thread: { readonly threadId: string; readonly providerInstanceId: string };
}) =>
  Effect.gen(function* () {
    const threads = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
    if (Option.isNone(threads)) return false;
    const shell = yield* threads.value
      .getThreadShell(scope.thread.threadId as Parameters<typeof threads.value.getThreadShell>[0])
      .pipe(Effect.orElseSucceed(() => null));
    return (
      shell !== null &&
      shell.deletedAt === null &&
      shell.archivedAt === null &&
      shell.runtimeMode === "full-access" &&
      shell.interactionMode === "default" &&
      shell.activeRunId !== null &&
      shell.providerInstanceId === scope.thread.providerInstanceId
    );
  });

const APP_INFO_TTL_MS = 10 * 60 * 1000;
const APP_INFO_CACHE_MAX = 100;
type AppInfo = NonNullable<ComputerUseActionResult["application"]>;
/** What the desktop app said about each bundle id: its full name and icon. */
const appInfoCache = new Map<string, { readonly at: number; readonly info: AppInfo }>();

type AppSubject = AccessRequestSubject & { readonly kind: "app" };

/** Forgets looked-up apps; for tests. */
export function clearAppSubjectCache(): void {
  appInfoCache.clear();
}

const rememberAppInfo = (bundleId: string, info: AppInfo, now: number) => {
  const key = bundleId.trim().toLowerCase();
  appInfoCache.delete(key);
  if (appInfoCache.size >= APP_INFO_CACHE_MAX) {
    const oldest = appInfoCache.keys().next();
    if (oldest.done !== true) appInfoCache.delete(oldest.value);
  }
  appInfoCache.set(key, { at: now, info });
};

/** The refusal for an app whose process reports no bundle id: nothing falls back to its name. */
export const noBundleId = (name: string) =>
  new ComputerUseToolError({
    reason: `${name} reports no bundle id, so Persi cannot tell which app it is and nothing was sent. Apps are allowed by bundle id, never by name.`,
  });

/**
 * The app a name means, for `computer_open` and `request_access`, where the
 * app may be closed. A running app is the one whose window that name acts on,
 * with the bundle id read from that window's process; a closed one is the
 * installed bundle with that name. When a running app and an installed one
 * both go by the name with different bundle ids, it is refused: the person
 * could not tell from the card which one they allow. Nothing resolves to a
 * name alone. `held` says whether a running app's bundle is already allowed:
 * then no card is shown, so the installed lookup and its ambiguity check are
 * skipped. Pass it only when the action is pinned to that bundle (`open -b`).
 */
export const resolveApp = <R = never>(
  name: string,
  options?: { readonly held?: (app: AppIdentity) => Effect.Effect<boolean, never, R> },
) =>
  Effect.gen(function* () {
    const broker = yield* ComputerUseBroker.ComputerUseBroker;
    const wanted = name.trim();
    // An older host refuses appWindow (it cannot check bundle ids), and that ends it here.
    const window = (yield* broker.invoke({ kind: "appWindow", application: wanted })).application;
    if (window !== undefined && window.bundleId === undefined)
      return yield* noBundleId(window.name);
    if (window?.bundleId !== undefined && options?.held !== undefined) {
      const running: AppIdentity = { name: window.name, bundleId: window.bundleId };
      if (yield* options.held(running)) return running;
    }
    const installed = yield* broker.invoke({ kind: "appInfo", application: wanted }).pipe(
      Effect.map((result) => result.application),
      Effect.orElseSucceed(() => undefined),
    );
    if (
      window?.bundleId !== undefined &&
      installed?.bundleId !== undefined &&
      !sameBundleId(window.bundleId, installed.bundleId)
    ) {
      return yield* new ComputerUseToolError({
        reason: `Two apps go by "${wanted}" on this Mac: ${window.bundleId} is running and ${installed.bundleId} is installed, so Persi cannot tell which one is meant and nothing was sent. Ask the user which app they mean.`,
      });
    }
    const now = yield* Clock.currentTimeMillis;
    if (installed?.bundleId !== undefined) rememberAppInfo(installed.bundleId, installed, now);
    if (window?.bundleId !== undefined) {
      return { name: window.name, bundleId: window.bundleId } satisfies AppIdentity;
    }
    if (installed?.bundleId !== undefined) {
      return { name: installed.name, bundleId: installed.bundleId } satisfies AppIdentity;
    }
    return yield* new ComputerUseToolError({
      reason: `Could not find an app named "${wanted}" on this Mac, so nothing was asked or allowed. Use the name macOS shows for it.`,
    });
  });

/**
 * An app's card subject, keyed by the bundle id the host read for it. The
 * desktop app adds the app's full name and icon for that bundle; without it
 * the card shows the running name and a generic app glyph. What it said is
 * remembered per bundle id for ten minutes. The key never comes from that
 * lookup: it is the bundle id given.
 */
export const appTarget = (app: AppIdentity) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    // The app is on this machine; cards on another machine's window name it (1427 AC-07).
    const hostLabel = yield* thisMachineLabel;
    const cached = appInfoCache.get(app.bundleId.trim().toLowerCase());
    let info: AppInfo | undefined;
    if (cached !== undefined && now - cached.at < APP_INFO_TTL_MS) {
      info = cached.info;
    } else {
      const broker = yield* ComputerUseBroker.ComputerUseBroker;
      info = yield* broker
        .invoke({ kind: "appInfo", application: app.name, bundleId: app.bundleId })
        .pipe(
          Effect.map((result) => result.application),
          Effect.orElseSucceed(() => undefined),
        );
      // A description of another bundle, or of none (no app found), is not this app's.
      if (info !== undefined && !sameBundleId(info.bundleId, app.bundleId)) info = undefined;
      if (info !== undefined) rememberAppInfo(app.bundleId, info, now);
    }
    const subject: AppSubject = {
      kind: "app",
      key: appBundleGrantKey(app.bundleId),
      label: appLabel(app.name, info?.displayName),
      detail: appAccessDetail(app.bundleId),
      ...(info?.icon === undefined ? {} : { icon: info.icon }),
      ...(hostLabel === undefined ? {} : { hostLabel }),
    };
    return { subject, name: app.name, bundleId: app.bundleId };
  });

/** This machine as the person knows it; its own module, so AccessRequests reads it without a cycle. */
export { thisMachineLabel };

/** The grant key of one device on one host. */
export const deviceGrantKey = (hostId: string, deviceId: string) =>
  accessGrantKey("device", `${hostId}/${deviceId}`);

export const deviceSubject = (device: DeviceSummary): AccessRequestSubject => ({
  kind: "device",
  key: deviceGrantKey(device.hostId, device.id),
  label: device.name,
  detail: DEVICE_ACCESS_DETAIL,
  platform: device.platform,
  ...(device.hostId === "local" ? {} : { hostLabel: device.hostId }),
});

/** "Notes", "Notes and Mail", "Notes, Mail and Calendar". */
export const joinNames = (names: ReadonlyArray<string>) =>
  names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** "Use System Settings and Notes", "Control iPhone 17 Pro", or both. */
export function accessTitle(subjects: ReadonlyArray<AccessRequestSubject>): string {
  const apps = subjects.filter((subject) => subject.kind !== "device").map((s) => s.label);
  const devices = subjects.filter((subject) => subject.kind === "device").map((s) => s.label);
  const parts = [
    ...(apps.length > 0 ? [`Use ${joinNames(apps)}`] : []),
    ...(devices.length > 0
      ? [`${apps.length > 0 ? "control" : "Control"} ${joinNames(devices)}`]
      : []),
  ];
  return parts.join(" and ");
}

export type AccessGateResult =
  | {
      readonly status: "allowed";
      readonly asked: boolean;
      readonly scope?: "thread" | "machine";
      /** Some subjects were allowed by the thread's Full access, not a card; nothing was saved. */
      readonly byFullAccess?: true;
    }
  | { readonly status: "denied" | "cancelled" | "timed_out"; readonly asked: true };

/**
 * Asks the user for the subjects this thread may not use yet, in one card.
 * Nothing to ask means allowed without a card. A thread in Full access is not
 * asked for ordinary apps on this machine (`fullAccessCovers`); that allow is
 * never saved as a grant, so it ends when the thread leaves Full access.
 */
export const ensureAccess = (input: {
  readonly scope: McpInvocationScope & { readonly thread: { readonly threadId: string } };
  readonly subjects: ReadonlyArray<AccessRequestSubject>;
  readonly reason: string;
  readonly timeoutMs?: number | undefined;
  readonly clientRequestId?: string | undefined;
}) =>
  Effect.gen(function* () {
    const access = yield* AccessRequests.AccessRequests;
    const threadId = input.scope.thread.threadId as Parameters<typeof access.isAllowed>[0];
    const missing: Array<AccessRequestSubject> = [];
    for (const subject of input.subjects) {
      if (missing.some((other) => other.key === subject.key)) continue;
      if (!(yield* access.isAllowed(threadId, subject.key))) missing.push(subject);
    }
    if (missing.length === 0) return { status: "allowed", asked: false } as AccessGateResult;
    let byFullAccess = false;
    if (missing.some(fullAccessCovers) && (yield* callerInFullAccess(input.scope))) {
      const before = missing.length;
      missing.splice(0, missing.length, ...missing.filter((subject) => !fullAccessCovers(subject)));
      byFullAccess = missing.length < before;
    }
    if (missing.length === 0)
      return { status: "allowed", asked: false, byFullAccess: true } as AccessGateResult;
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const result = yield* service.requestAccess(input.scope, {
      accessTitle: accessTitle(missing),
      reason: input.reason,
      subjects: missing,
      timeoutMs: input.timeoutMs,
      clientRequestId: input.clientRequestId,
    });
    return result.status === "allowed"
      ? ({
          status: "allowed",
          asked: true,
          ...(result.scope === undefined ? {} : { scope: result.scope }),
          ...(byFullAccess ? { byFullAccess: true } : {}),
        } as AccessGateResult)
      : ({ status: result.status, asked: true } as AccessGateResult);
  });

/** What a tool tells the agent when the card did not end in Allow. */
export function accessRefusal(status: "denied" | "cancelled" | "timed_out", title: string): string {
  switch (status) {
    case "denied":
      return `The user did not allow this (${title}). Do not try again in this turn; tell the user what you needed it for, or carry on without it.`;
    case "timed_out":
      return `The user did not answer the access request (${title}) in time. Tell the user what you need and ask again with request_access when they are back.`;
    case "cancelled":
      return `The access request (${title}) ended before the user answered.`;
  }
}
