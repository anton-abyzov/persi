import { useSyncExternalStore } from "react";

import { type AccountSwitchOutcome, getAccountSwitcher } from "../../cloud/accountSwitcher";
import { txNow } from "../../i18n";
import { toastManager } from "../ui/toast";

/**
 * The switch in flight (2005). A cold account takes 2 to 3 s to show, so the
 * account button says "Opening <name>" at once, a toast says so past
 * `SLOW_SWITCH_MS` (also with the sidebar hidden), and every other click,
 * shortcut or palette entry waits for it.
 */
export interface PendingAccountSwitch {
  /** Null: "Add account" is opening its window. */
  readonly accountId: string | null;
  readonly name: string | null;
}

const SLOW_SWITCH_MS = 800;
/**
 * How long "Opening…" waits for the app's answer. The app gives up on a cold account itself
 * within 90 s; past this the window stops waiting, so a hub that went away cannot leave the
 * menu stuck.
 */
export const SWITCH_ANSWER_CAP_MS = 120_000;

let pending: PendingAccountSwitch | null = null;
const listeners = new Set<() => void>();
function setPending(next: PendingAccountSwitch | null): void {
  pending = next;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const getPending = () => pending;

export function useAccountSwitchPending(): PendingAccountSwitch | null {
  return useSyncExternalStore(subscribe, getPending, getPending);
}

const openingTitle = (next: PendingAccountSwitch) =>
  next.accountId === null
    ? txNow("Opening a window for the new account…")
    : txNow("Opening {name}…", { name: next.name ?? txNow("Persi account") });

function failureToast(next: PendingAccountSwitch, description: string, retry: () => void) {
  return {
    type: "error" as const,
    title:
      next.accountId === null
        ? txNow("Could not add an account")
        : txNow("Could not open {name}", { name: next.name ?? txNow("Persi account") }),
    description,
    timeout: 0,
    actionProps: { children: txNow("Try again"), onClick: retry },
    data: { hideCopyButton: true },
  };
}

/** What a background service too old for several accounts asks of the person. */
export const serviceOutdatedText = () =>
  txNow(
    "The background service on this computer runs an older Persi that does not know about other accounts. Choose Update at the bottom of the sidebar, then try again.",
  );

function describe(outcome: AccountSwitchOutcome | "no-answer"): string {
  return outcome === "full"
    ? txNow("Up to five accounts. Remove one to add another.")
    : outcome === "not-found"
      ? txNow("That account is no longer on the list.")
      : outcome === "service-outdated"
        ? serviceOutdatedText()
        : outcome === "no-answer"
          ? txNow("The app did not answer in time. This window stays as it is.")
          : txNow("It did not open. This window stays as it is.");
}

function run(next: PendingAccountSwitch, start: () => Promise<AccountSwitchOutcome> | undefined) {
  if (pending !== null) return;
  const started = start();
  if (started === undefined) return;
  setPending(next);
  let toastId: string | null = null;
  const slow = setTimeout(() => {
    toastId = toastManager.add({
      type: "loading",
      title: openingTitle(next),
      timeout: 0,
      data: { hideCopyButton: true },
    });
  }, SLOW_SWITCH_MS);
  const retry = () => run(next, start);
  let settled = false;
  let failureId: string | null = null;
  const settle = (failure: string | null, outcome?: AccountSwitchOutcome | "no-answer") => {
    if (settled) {
      // The app answered after the window stopped waiting: the switch went through after all.
      if (outcome === "ok" && failureId !== null) toastManager.close(failureId);
      return;
    }
    settled = true;
    clearTimeout(slow);
    clearTimeout(cap);
    setPending(null);
    if (toastId !== null) toastManager.close(toastId);
    if (failure === null) return;
    // "full" and "not-found" do not get better by trying again.
    const toast = failureToast(next, failure, retry);
    failureId = toastManager.add(
      outcome === "full" || outcome === "not-found" ? { ...toast, actionProps: undefined } : toast,
    );
  };
  const cap = setTimeout(() => settle(describe("no-answer"), "no-answer"), SWITCH_ANSWER_CAP_MS);
  started.then(
    (outcome) => settle(outcome === "ok" ? null : describe(outcome), outcome),
    (cause: unknown) =>
      settle(cause instanceof Error ? cause.message : txNow("Try again in a moment.")),
  );
}

export const reportFailure = (cause: unknown) =>
  toastManager.add({
    type: "error",
    title: txNow("Could not switch accounts"),
    description: cause instanceof Error ? cause.message : txNow("Try again in a moment."),
  });

/** Switches to an account once at a time; failures say so in a toast with "Try again". */
export function switchToAccount(accountId: string): void {
  const switcher = getAccountSwitcher();
  const account = switcher?.getState().accounts.find((entry) => entry.id === accountId);
  if (account?.current === true) return;
  run({ accountId, name: account === undefined ? null : (account.name ?? account.email) }, () =>
    getAccountSwitcher()?.switchTo(accountId),
  );
}

/** Opens "Add account"; failures say so in a toast with "Try again". */
export function addAccount(): void {
  run({ accountId: null, name: null }, () => getAccountSwitcher()?.add());
}
