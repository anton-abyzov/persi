import { useSyncExternalStore } from "react";

import type { BrowserClaimRefusal } from "./accountSwitcher";

/**
 * The Persi account this window has accepted (2005, AC-05). Clerk reports who
 * signed in; until this names the same user, nothing that uses the Clerk token
 * runs: the relay session, the Connect route reconciler, the session guard,
 * the cloud link driver and controller, onboarding's automatic turn-on and the
 * session record.
 */
let claimed: string | null = null;

/** Why this window signed out the account that signed in to it. */
export type ClaimRefusal =
  | {
      readonly kind: "elsewhere";
      readonly accountId: string;
      readonly name: string | null;
      readonly email: string | null;
    }
  | {
      readonly kind: "separate";
      readonly email: string | null;
      /** A browser's reason; absent in the desktop app. */
      readonly reason?: BrowserClaimRefusal;
    };

// Kept for the tab: the sign-out that follows a refusal may reload the page.
const REFUSAL_KEY = "specwithcode.connect.claim-refusal";

function readStoredRefusal(): ClaimRefusal | null {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(REFUSAL_KEY) ?? "null") as {
      readonly kind?: unknown;
    } | null;
    return value?.kind === "elsewhere" || value?.kind === "separate"
      ? (value as ClaimRefusal)
      : null;
  } catch {
    return null;
  }
}

let refusal: ClaimRefusal | null = typeof window === "undefined" ? null : readStoredRefusal();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function readClaimedConnectAccount(): string | null {
  return claimed;
}

export function setClaimedConnectAccount(userId: string | null): void {
  if (claimed === userId) return;
  claimed = userId;
  notify();
}

export function useClaimedConnectAccount(): string | null {
  return useSyncExternalStore(subscribe, readClaimedConnectAccount, () => null);
}

export function readClaimRefusal(): ClaimRefusal | null {
  return refusal;
}

export function setClaimRefusal(next: ClaimRefusal | null): void {
  refusal = next;
  try {
    if (next === null) window.sessionStorage.removeItem(REFUSAL_KEY);
    else window.sessionStorage.setItem(REFUSAL_KEY, JSON.stringify(next));
  } catch {
    // Shown for this page only.
  }
  notify();
}

export function useClaimRefusal(): ClaimRefusal | null {
  return useSyncExternalStore(subscribe, readClaimRefusal, () => null);
}

/**
 * Whether a token-using part may run for this Clerk user: only once the window
 * has accepted that same user.
 */
export function isClaimedConnectAccount(userId: string | null | undefined): userId is string {
  return typeof userId === "string" && userId.length > 0 && claimed === userId;
}
