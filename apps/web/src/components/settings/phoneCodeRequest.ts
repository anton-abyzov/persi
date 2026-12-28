/**
 * "Show QR code" pressed away from the row that makes the code: in the add
 * dialog, which the account menu can open over any screen. The press leaves one
 * request here; the row on Settings > Machines takes it once, when it knows this
 * computer's address and access. A request nobody took lapses, so going to
 * Machines later never opens a code by itself.
 */
interface PhoneCodeRequest {
  readonly at: number;
}

const REQUEST_LIFETIME_MS = 15_000;

let pending: PhoneCodeRequest | null = null;
const listeners = new Set<() => void>();

function set(next: PhoneCodeRequest | null): void {
  pending = next;
  for (const listener of listeners) listener();
}

/** Call from a press only: taking the request makes a one-time code. */
export function requestPhoneCode(): void {
  set({ at: Date.now() });
}

/** True for the one caller that gets the request; false when there is none or it lapsed. */
export function takePhoneCodeRequest(): boolean {
  if (pending === null) return false;
  const fresh = Date.now() - pending.at <= REQUEST_LIFETIME_MS;
  set(null);
  return fresh;
}

export function readPhoneCodeRequest(): PhoneCodeRequest | null {
  return pending;
}

export function subscribePhoneCodeRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
