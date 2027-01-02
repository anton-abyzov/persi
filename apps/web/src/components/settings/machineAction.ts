import { useSyncExternalStore } from "react";
import {
  requestAccountMachineConnect,
  subscribeAccountAutoConnectStates,
  accountAutoConnectStates,
} from "../../studio/grantedAccountMachines";
import { txNow } from "../../i18n";

// The notice, the card, its fold and the join form can all submit the same change.
// Keep the lease outside their lifetimes. A pending confirmation also owns the lease.
export const workKey = (from: string, to: string) => JSON.stringify(["work", from, to]);
export const appKey = (to: string) => JSON.stringify(["app", to]);
type State = { readonly action: string; readonly slow: boolean };
let active = new Map<string, State>();
const listeners = new Set<() => void>();
// Rosters render a variable number of machines. Publish one immutable snapshot
// so their controls can observe the same operations as individual cards.
function publish(key: string, state?: State) {
  active = new Map(active);
  if (state) active.set(key, state);
  else active.delete(key);
  for (const listener of listeners) listener();
}
const readActions = (): ReadonlyMap<string, State> => active;
export function useMachineActions() {
  return useSyncExternalStore(subscribe, readActions, readActions);
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useMachineAction(key: string) {
  const read = () => active.get(key);
  return useSyncExternalStore(subscribe, read, read);
}
// When each change last went through, so a window that just changed access offers no
// second send inside the other machine's one-minute limit. Kept beside the lease: the
// card, its popup and the access notice all change the same grant.
let changed = new Map<string, number>();
// The end each change answered with. The list is read again after the answer and can
// lag or fail, so the result is told from the answer itself.
let ends = new Map<string, string | null>();
export function noteMachineActionDone(
  key: string,
  expiresAt: string | null = null,
  at: number = Date.now(),
) {
  changed = new Map(changed).set(key, at);
  ends = new Map(ends).set(key, expiresAt);
  for (const listener of listeners) listener();
}
/** The end the last change under `key` answered with, null when none is known. */
export function useMachineActionDoneEnd(key: string) {
  const read = () => ends.get(key) ?? null;
  return useSyncExternalStore(subscribe, read, read);
}
/** When the change under `key` last went through in this window, null when it has not. */
export function useMachineActionDoneAt(key: string) {
  const read = () => changed.get(key) ?? null;
  return useSyncExternalStore(subscribe, read, read);
}
export const unconfirmed = () =>
  txNow(
    "No reply yet. The change may still take effect. Refresh Machines to check before trying again.",
  );
export function actionError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/retry|choose .* again|try again|wait a minute/i.test(message)) return txNow(message);
  return `${txNow(message)} ${txNow("Refresh Machines and check the result before retrying.")}`;
}

export function beginMachineAction(key: string, action: string) {
  if (active.has(key)) return null;
  publish(key, { action, slow: false });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  return {
    get slow() {
      return active.get(key)?.slow === true;
    },
    // Start only once the person has confirmed. A deadline is not a cancellation:
    // keep the lock until the original request settles, including across a remount.
    watch(onSlow?: (message: string) => void) {
      if (done) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        publish(key, { action, slow: true });
        onSlow?.(unconfirmed());
      }, 20_000);
    },
    finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      publish(key);
    },
  };
}

// A true return means only that the account reconciler took the request.
// It synchronously publishes "connecting", then removes the row once saved
// (or on sign-out). The actual app status, including code approval, is on the card.
export function requestAccountConnection(id: string) {
  if (!requestAccountMachineConnect([id])) return null;
  return new Promise<void>((resolve, reject) => {
    const check = () => {
      const state = accountAutoConnectStates().get(id);
      if (state?.phase === "connecting") return;
      unsubscribe();
      if (!state) resolve();
      else
        reject(
          new Error(
            [txNow(state.reason), state.phase === "failed" && state.detail]
              .filter(Boolean)
              .join(" "),
          ),
        );
    };
    const unsubscribe = subscribeAccountAutoConnectStates(check);
    check();
  });
}
