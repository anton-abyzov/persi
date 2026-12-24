/**
 * The two messages of a Linux machine's screen service on the host socket
 * (2018), and the nonce between them. Reading the key file and checking the
 * signature belong to the caller (`ScreenShareHttp.ts`).
 */
import {
  SCREEN_SHARE_HOST_HELLO_MS,
  SCREEN_SHARE_SYSTEM_SIGNATURE_PATTERN,
} from "@specweave-studio/contracts";
import { newSystemHostNonce } from "@specweave-studio/shared/systemHostProof";

/** Both messages are far shorter; nothing longer is worth reading from a caller nobody vouched for. */
const MAX_MESSAGE_LENGTH = 256;
/** How long the service has to answer a challenge. */
export const SYSTEM_HOST_CHALLENGE_MS = SCREEN_SHARE_HOST_HELLO_MS;

export type SystemHostMessage =
  | { readonly t: "hello" }
  | { readonly t: "proof"; readonly sig: string };

/** `system_hello` or `system_proof`, or null for any other message. */
export const systemHostMessageOf = (message: string | Uint8Array): SystemHostMessage | null => {
  if (typeof message !== "string" || message.length > MAX_MESSAGE_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { t, v, sig } = parsed as Record<string, unknown>;
  if (t === "system_hello") return v === 1 ? { t: "hello" } : null;
  return t === "system_proof" &&
    typeof sig === "string" &&
    SCREEN_SHARE_SYSTEM_SIGNATURE_PATTERN.test(sig)
    ? { t: "proof", sig }
    : null;
};

/** One socket's open challenge: a new one replaces it, and any answer uses it up. */
export class SystemHostChallenge {
  private open: { readonly nonce: string; readonly untilMs: number } | null = null;

  issue(nowMs: number): string {
    const nonce = newSystemHostNonce();
    this.open = { nonce, untilMs: nowMs + SYSTEM_HOST_CHALLENGE_MS };
    return nonce;
  }

  /** The nonce an answer arriving now must have signed, once; null when none is open or it ran out. */
  take(nowMs: number): string | null {
    const { open } = this;
    this.open = null;
    return open !== null && nowMs < open.untilMs ? open.nonce : null;
  }
}
