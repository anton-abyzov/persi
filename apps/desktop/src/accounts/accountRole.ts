import {
  ACCOUNT_ID_ENV,
  ACCOUNT_LOOK_PROFILE_ENV,
  ACCOUNT_SHOWN_ENV,
  resolveAccountProcessRole,
} from "./accountChildMode.ts";

/** What this process is, read once: the main account's app (the hub) or an extra account. */
export const accountRole = resolveAccountProcessRole({
  env: process.env,
  hasPipe: typeof process.send === "function",
});
export const isExtraAccount = accountRole.role === "child";
// Started with an extra account's environment: the main account's app, with the hub's values.
if (accountRole.role === "hub" && accountRole.env !== undefined) {
  for (const [name, value] of Object.entries(accountRole.env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

const child = isExtraAccount;
/** Null outside an extra account. */
export const accountLookProfile = child ? (process.env[ACCOUNT_LOOK_PROFILE_ENV] ?? null) : null;
const startsShown = !child || process.env[ACCOUNT_SHOWN_ENV] === "1";
// This process's server and agents inherit the environment. They keep the home and its
// marker; the rest would make an app they start believe it is this account.
if (child) {
  for (const name of [ACCOUNT_ID_ENV, ACCOUNT_SHOWN_ENV, ACCOUNT_LOOK_PROFILE_ENV]) {
    delete process.env[name];
  }
}

/**
 * Whether this account's windows may be on screen. While another account is shown they stay
 * hidden, and whatever wants one asks for a switch instead.
 */
let shown = startsShown;
let requestReveal: () => void = () => undefined;
let mainWindowReady: () => void = () => undefined;

export const accountWindowsShown = (): boolean => shown;
export const setAccountWindowsShown = (next: boolean): void => {
  shown = next;
};
/** True when the caller may show its window; else the switch to this account is on its way. */
export const mayRevealAccountWindow = (): boolean => {
  if (!shown) requestReveal();
  return shown;
};
/** The main window has drawn its first page and can be shown. */
export const reportMainWindowReady = (): void => mainWindowReady();
export const connectAccountWindows = (listeners: {
  readonly requestReveal: () => void;
  readonly mainWindowReady: () => void;
}): void => {
  requestReveal = listeners.requestReveal;
  mainWindowReady = listeners.mainWindowReady;
};

/**
 * Set before a quit this process starts by itself: a failed start, a signal, a second copy of
 * it. In an extra account such a quit ends that account only; a quit the person asks for (the
 * menu, Cmd+Q, the Dock) is the whole app's.
 */
let ownQuit = false;
export const markOwnQuit = (): void => {
  ownQuit = true;
};
export const isOwnQuit = (): boolean => ownQuit;
