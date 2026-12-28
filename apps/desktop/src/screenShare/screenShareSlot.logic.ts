import {
  SCREEN_SHARE_SILENCE_MS,
  SCREEN_SHARE_TAKEOVER_TTL_MS,
  type ScreenShareBusyDetail,
  type ScreenShareEndReason,
  type ScreenShareHostBlock,
} from "@specweave-studio/contracts";

import type { ScreenShareStore } from "./ScreenShareStore.ts";
import type { Session } from "./screenShareSessionState.ts";

/** Maximum concurrent challengers the host allows to prove their identity while a slot is held. */
export const SCREEN_SHARE_HOST_MAX_CHALLENGERS = 2;

/** Maximum live takeover tokens kept at once so a single incumbent cannot grow memory without bound. */
const MAX_TAKEOVER_TOKENS = 16;

/**
 * Priority tier of a proven viewer on this host (2090):
 * - 0: unapproved, first-use, or one-time view (`allowed_once`, unless live with a stored control grant)
 * - 1: permanent view grant (without control)
 * - 2: permanent control grant (unlock/login grants add lock/login ability, not extra priority)
 */
export type ScreenShareGrantTier = 0 | 1 | 2;

type GrantReader = Pick<ScreenShareStore, "hasGrant" | "hasControlGrant">;

export function viewerGrantTier(
  store: GrantReader,
  thumbprint: string,
  firstUse: boolean,
): ScreenShareGrantTier {
  if (firstUse || !store.hasGrant(thumbprint)) return 0;
  return store.hasControlGrant(thumbprint) ? 2 : 1;
}

export function incumbentGrantTier(
  store: GrantReader,
  session: Pick<Session, "device" | "outcome" | "firstUse" | "phase">,
): ScreenShareGrantTier {
  // A live incumbent holding a stored control grant ranks as tier 2 even if its view started as
  // `allowed_once` or first-use (2090 AC-04).
  if (session.phase === "live" && store.hasControlGrant(session.device.thumbprint)) return 2;
  if (session.outcome === "allowed_once") return 0;
  const firstUse = session.phase === "live" ? false : session.firstUse;
  return viewerGrantTier(store, session.device.thumbprint, firstUse);
}

export interface ScreenShareChallengerBlock {
  readonly reason: ScreenShareEndReason;
  readonly why?: "locked_no_grant";
  readonly block?: ScreenShareHostBlock;
}

/**
 * Checks whether a proven challenger can be admitted on this host right now, before any incumbent
 * is evicted or any takeover token is offered or consumed (2090).
 */
export function challengerAdmissibilityBlock(input: {
  readonly platformSupported: boolean;
  readonly storeSupported: boolean;
  readonly enabled: boolean;
  readonly screenRecording: boolean;
  readonly inCooldown: boolean;
  readonly granted: boolean;
  readonly front: "desktop" | "lock" | "login" | "other" | "none" | undefined;
  readonly locked: boolean;
  readonly mayLogin: boolean;
  readonly systemPresent: boolean;
  readonly displayCount: number;
  readonly noDisplay: boolean;
}): ScreenShareChallengerBlock | null {
  if (!input.platformSupported || !input.storeSupported) return { reason: "unsupported" };
  if (!input.enabled) return { reason: "off" };
  if (!input.screenRecording) return { reason: "no_permission" };
  if (input.inCooldown) return { reason: "cooldown" };
  if (!input.granted && (input.front === "lock" || input.locked)) {
    return { reason: "denied", why: "locked_no_grant" };
  }
  if (input.front === "login" && (!input.granted || !input.mayLogin)) {
    return { reason: "denied", block: "login_screen" };
  }
  if (input.front === "other" || input.front === "none") {
    return { reason: "busy", block: "other_session" };
  }
  if (input.granted) {
    if (input.systemPresent && (input.displayCount === 0 || input.noDisplay)) {
      return { reason: "unsupported", block: "no_display" };
    }
    if (input.displayCount === 0) return { reason: "no_permission" };
  }
  return null;
}

interface TakeOverTokenEntry {
  readonly incumbentSid: string;
  readonly thumbprint: string;
  readonly expiresAt: number;
}

/**
 * Single-use, short-lived takeover tokens bound to one incumbent session and one challenger
 * thumbprint (2090). Discarded when the incumbent ends or when the challenger's grant is removed.
 */
export class TakeOverTokens {
  private readonly tokens = new Map<string, TakeOverTokenEntry>();

  issue(incumbentSid: string, thumbprint: string, now: number): string {
    this.prune(now);
    // Replace any older unused token for the same (incumbent, challenger) pair.
    for (const [token, entry] of this.tokens) {
      if (entry.incumbentSid === incumbentSid && entry.thumbprint === thumbprint) {
        this.tokens.delete(token);
      }
    }
    while (this.tokens.size >= MAX_TAKEOVER_TOKENS) {
      const oldest = this.tokens.keys().next().value;
      if (oldest === undefined) break;
      this.tokens.delete(oldest);
    }
    const random = crypto.getRandomValues(new Uint8Array(18));
    const token = Buffer.from(random).toString("base64url");
    this.tokens.set(token, {
      incumbentSid,
      thumbprint,
      expiresAt: now + SCREEN_SHARE_TAKEOVER_TTL_MS,
    });
    return token;
  }

  consume(token: string, incumbentSid: string, thumbprint: string, now: number): boolean {
    this.prune(now);
    const entry = this.tokens.get(token);
    if (entry === undefined) return false;
    if (entry.expiresAt <= now) {
      this.tokens.delete(token);
      return false;
    }
    if (entry.incumbentSid !== incumbentSid || entry.thumbprint !== thumbprint) return false;
    this.tokens.delete(token);
    return true;
  }

  clearForIncumbent(incumbentSid: string): void {
    for (const [token, entry] of this.tokens) {
      if (entry.incumbentSid === incumbentSid) this.tokens.delete(token);
    }
  }

  revokeDevice(thumbprint: string): void {
    for (const [token, entry] of this.tokens) {
      if (entry.thumbprint === thumbprint) this.tokens.delete(token);
    }
  }

  clearAll(): void {
    this.tokens.clear();
  }

  private prune(now: number): void {
    for (const [token, entry] of this.tokens) {
      if (entry.expiresAt <= now) this.tokens.delete(token);
    }
  }
}

export type ContentionDecision =
  | { readonly kind: "preempt_ask" }
  | { readonly kind: "reap_stale" }
  | { readonly kind: "take_over" }
  | {
      readonly kind: "refuse";
      readonly busy: ScreenShareBusyDetail;
      readonly offerTakeOver: boolean;
    };

/**
 * Pure slot arbitration after a challenger has proven its device key (2090).
 *
 * - An unanswered pending ask (`hello`, `proof`, `prompt`) yields immediately to any approved
 *   viewer (`tier >= 1`) without striking the preempted device.
 * - An active human approval (`authenticating`, `code`, live control `authenticating`) or pending
 *   remote unlock (`unlockPending`) is protected from preemption for every challenger.
 * - A stale live viewer (`now - lastHeard > SCREEN_SHARE_SILENCE_MS`) is reaped immediately so
 *   a stuck connection cannot block the next viewer.
 * - A healthy live viewer is never silently kicked: an approved challenger of equal or higher
 *   tier receives a single-use takeover offer unless it already presented a valid signed token.
 */
export function decideContention(input: {
  readonly incumbent: Pick<Session, "phase" | "lastHeard" | "control">;
  readonly challengerTier: ScreenShareGrantTier;
  readonly incumbentTier: ScreenShareGrantTier;
  readonly now: number;
  readonly promoting: boolean;
  readonly unlockPending: boolean;
  readonly consumeTakeOver: () => boolean;
}): ContentionDecision {
  const {
    incumbent,
    challengerTier,
    incumbentTier,
    now,
    promoting,
    unlockPending,
    consumeTakeOver,
  } = input;
  if (promoting) {
    return { kind: "refuse", busy: "viewing", offerTakeOver: false };
  }
  if (
    unlockPending ||
    incumbent.phase === "authenticating" ||
    incumbent.phase === "code" ||
    (incumbent.phase === "live" && incumbent.control.mode === "authenticating")
  ) {
    return { kind: "refuse", busy: "approving", offerTakeOver: false };
  }
  if (incumbent.phase === "hello" || incumbent.phase === "proof" || incumbent.phase === "prompt") {
    if (challengerTier >= 1) return { kind: "preempt_ask" };
    return { kind: "refuse", busy: "asking", offerTakeOver: false };
  }
  // Incumbent is live.
  if (now - incumbent.lastHeard > SCREEN_SHARE_SILENCE_MS) {
    return { kind: "reap_stale" };
  }
  if (challengerTier >= 1 && challengerTier >= incumbentTier) {
    if (consumeTakeOver()) return { kind: "take_over" };
    return { kind: "refuse", busy: "viewing", offerTakeOver: true };
  }
  return { kind: "refuse", busy: "viewing", offerTakeOver: false };
}
