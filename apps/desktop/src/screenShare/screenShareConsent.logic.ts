// @effect-diagnostics globalDate:off -- Formatting the injected clock.
import {
  SCREEN_SHARE_LOGIN_GRANT_ID_PREFIX,
  SCREEN_SHARE_UNLOCK_GRANT_ID_PREFIX,
  SCREEN_SHARE_CONTROL_ASKS,
  SCREEN_SHARE_PROMPT_MS,
  SCREEN_SHARE_WIRE,
  decodeScreenShareJson as jsonBody,
  encodeScreenShareWireJson,
  type ScreenShareControlReason,
  type ScreenShareControlState,
  type ScreenShareEndReason,
  type ScreenShareSessionState,
  type ScreenShareAuditLockEvent,
  type ScreenShareGrant,
  type ScreenShareTakenBackBy,
  type ScreenShareViewerDevice,
} from "@specweave-studio/contracts";
import { deviceShortIdOfThumbprint } from "@specweave-studio/shared/deviceShortId";
import {
  acceptScreenShareProof,
  makeScreenShareOpener,
  makeScreenShareSealer,
  screenShareCodeMatches,
  startScreenShareTarget,
} from "@specweave-studio/shared/screenShareChannel";

import { namedViewerOf as who, viewerName } from "./screenShareViewerName.logic.ts";
import type {
  ScreenShareApproval,
  ScreenSharePromptView,
  ScreenShareSessionDeps,
} from "./screenShareSession.deps.ts";
import type { ControlPromptView } from "./screenShareWindows.logic.ts";
import type { Session } from "./screenShareSessionState.ts";
/** After the system's dialog ended without a person, how long before another may be put up. */
export const AUTHENTICATE_PAUSE_MS = 3_000;
/** System dialogs one prompt may put up that end without a person, before it counts as Deny. */
export const AUTHENTICATE_TRIES = 3;

interface ConsentOwner {
  current(): Session | null;
  goLive(session: Session): void;
  sendControl(session: Session, state: ScreenShareControlState): void;
  sendState(session: Session, state: ScreenShareSessionState): void;
  end(session: Session, reason: ScreenShareEndReason, why?: "locked_no_grant"): void;
  start(session: Session, unlock: boolean): Promise<void>;
  changed(thumbprint: string, on: boolean): void;
  /** 2018: ends a session that has nothing to show or nobody to ask on the screen now in front. */
  turnedAway?(session: Session, asks: boolean): boolean;
  /** 2018: the login permission of a device changed. */
  loginChanged?(thumbprint: string): void;
}

/** All choices that can grant access share one system authentication dialog. */
export class ScreenShareConsent {
  private version = 0;
  private promptVersion = 0;
  private dismissNotice?: () => void;

  private showPrompt(view: ControlPromptView) {
    // An old notice must never dismiss a later request.
    this.promptVersion++;
    this.dismissNotice?.();
    delete this.dismissNotice;
    this.deps.prompt.show(view);
  }

  private readonly deps: ScreenShareSessionDeps;
  private readonly owner: ConsentOwner;

  constructor(deps: ScreenShareSessionDeps, owner: ConsentOwner) {
    this.deps = deps;
    this.owner = owner;
  }
  /** The system's dialog is up. A second one is never put over it. */
  private asking = false;
  /** When the system's dialog last ended without a person: no new one for a moment after. */
  private notPresentAt = Number.NEGATIVE_INFINITY;
  /** Counts every use of the switch, so an old answer cannot undo a newer choice. */
  private switchUses = 0;
  /**
   * Asks the system whether a person is here, for one named thing. False when
   * they are not, when it cannot be asked, or when another such dialog is up:
   * two dialogs at once would let one be answered in place of the other.
   */
  private async personPresent(
    reason: string,
    approval?: ScreenShareApproval,
  ): Promise<"present" | "without_unlock" | "absent" | "not_asked"> {
    if (this.asking) return "not_asked";
    // A dialog that was just cancelled or failed is not put straight back up:
    // a click that keeps summoning it gets one dialog every few seconds at most.
    if (this.deps.now() - this.notPresentAt < AUTHENTICATE_PAUSE_MS) return "not_asked";
    this.asking = true;
    let answer: boolean | "without_unlock" = false;
    try {
      answer = await this.deps.authenticate(reason, approval);
    } catch {
      answer = false;
    } finally {
      this.asking = false;
    }
    if (answer === true) return "present";
    if (answer === "without_unlock" && approval?.unlock === true) return answer;
    this.notPresentAt = this.deps.now();
    return "absent";
  }

  /** A button in the prompt window. Only the window's own frame may call this. */
  async answerPrompt(
    sid: string,
    answer: "deny" | "once" | "always",
    unlock = false,
  ): Promise<void> {
    const session = this.owner.current();
    if (session === null || session.sid !== sid) return;
    // While live, the only prompt up is the one asking about control.
    if (session.phase === "live") return this.answerControlPrompt(session, answer, unlock);
    // Deny needs nothing and wins at any point before the screen is shown.
    if (answer === "deny") return this.owner.end(session, "denied");
    if (session.phase !== "prompt" || this.asking) return;
    session.phase = "authenticating";
    const { shortId, thumbprint } = session.device;
    const label = viewerName(session.device);
    // The dialog says which of the two was pressed, so a press that was not the
    // person's own reads wrong to them before they authenticate.
    const present = await this.personPresent(
      answer === "always"
        ? `always allow "${label}" (${shortId}) to view this Mac's screen without asking again`
        : `allow "${label}" (${shortId}) to view this Mac's screen this once`,
      { action: "view", label, thumbprint, once: answer !== "always" },
    );
    // The session may have timed out, been denied or ended while the dialog was up:
    // then the answer is for nothing, and is dropped.
    if (this.owner.current() !== session || session.phase !== "authenticating") return;
    if (present !== "present") {
      // Not allowed, not denied: the prompt stays until someone answers or its time
      // runs out. A few dialogs that came to nothing are a refusal.
      if (present === "absent") session.authTries += 1;
      if (session.authTries >= AUTHENTICATE_TRIES) return this.owner.end(session, "denied");
      session.phase = "prompt";
      return;
    }
    session.outcome = answer === "always" ? "allowed_always" : "allowed_once";
    session.grantOnLive = answer === "always";
    if (!session.firstUse) return this.owner.goLive(session);
    session.phase = "code";
    session.cancelStage?.();
    const expiresAt = this.deps.now() + SCREEN_SHARE_PROMPT_MS;
    session.cancelStage = this.deps.after(SCREEN_SHARE_PROMPT_MS, () =>
      this.owner.end(session, "prompt_timeout"),
    );
    this.showPrompt({ ...this.promptOf(session), stage: "code", expiresAt });
    this.owner.sendState(session, { phase: "needs_code", triesLeft: session.codeTriesLeft });
  }

  /**
   * The switch. Turning on needs the system's authentication; turning off
   * needs nothing and ends whatever is running.
   */
  async setEnabled(enabled: boolean): Promise<boolean> {
    const { store } = this.deps;
    this.switchUses += 1;
    this.version++;
    if (!enabled) {
      const saved = store.setEnabled(false);
      const current = this.owner.current();
      if (current !== null) this.owner.end(current, "turned_off");
      this.deps.changed();
      return saved;
    }
    if (!this.deps.platformSupported || !store.supported) return false;
    if (store.enabled) return true;
    const use = this.switchUses;
    const present = await this.personPresent("turn on screen sharing for this Mac");
    // Turned off, or asked again, while the dialog was up: this answer is stale.
    const saved = present === "present" && use === this.switchUses && store.setEnabled(true);
    this.deps.changed();
    return saved;
  }

  removeGrant(thumbprint: string, by?: ScreenShareTakenBackBy): boolean {
    this.version++;
    const { store } = this.deps;
    const grant = this.unlockOwner(thumbprint);
    const had = store.hasUnlockGrant(thumbprint);
    const hadLogin = store.hasLoginGrant(thumbprint);
    const current = this.owner.current();
    const viewing = current?.device.thumbprint === thumbprint ? current : null;
    // Let in once, a device has no grant, but its view ends all the same.
    const allowed =
      grant ?? store.grants.find((held) => held.thumbprint === thumbprint) ?? viewing?.device;
    const saved = store.removeGrant(thumbprint);
    if (saved && by !== undefined && allowed !== undefined) this.auditTakenBack(allowed, by);
    if (saved && grant && had) {
      this.auditGrant(grant, false);
      if (hadLogin) this.auditGrant(grant, false, true);
    }
    if (viewing !== null) this.owner.end(viewing, "grant_removed");
    this.deps.changed();
    return saved;
  }

  hello(session: Session, body: Uint8Array): void {
    try {
      session.start = startScreenShareTarget({
        hello: jsonBody(body),
        environmentId: session.environmentId,
        sessionId: session.sid,
        attestedThumbprint: session.device.thumbprint,
        machineKey: this.deps.store.machineKey,
      });
      // 2018: where the server is not trusted, an ID that is not this key's is a false name.
      if (
        this.deps.system !== undefined &&
        deviceShortIdOfThumbprint(session.device.thumbprint) !== session.device.shortId
      )
        throw new Error("the short ID is another key's");
    } catch {
      return this.owner.end(session, "handshake_failed");
    }
    // This machine's record decides. A viewer that says it does not know this
    // machine is believed (it has no key to check against); one that says it
    // does is not, unless its person typed this machine's code here before.
    session.firstUse =
      !session.start.hello.knowsMachine || !this.deps.store.knowsDevice(session.device.thumbprint);
    session.phase = "proof";
    this.deps.send(
      session.sid,
      encodeScreenShareWireJson(SCREEN_SHARE_WIRE.challenge, session.start.challenge),
    );
  }

  /** Verifies the viewer's proof and installs session keys without touching prompt or slot state. */
  verifyProof(session: Session, body: Uint8Array): boolean {
    try {
      const accepted = acceptScreenShareProof({
        start: session.start!,
        proof: jsonBody(body),
        environmentId: session.environmentId,
        sessionId: session.sid,
        nowEpochSeconds: Math.floor(this.deps.now() / 1000),
      });
      // One start answers one proof. It is gone whether the proof held or not.
      delete session.start;
      session.code = accepted.code;
      if (accepted.takeOver !== undefined) session.takeOver = accepted.takeOver;
      session.sealer = makeScreenShareSealer(accepted.keys.toViewer, session.sid);
      session.opener = makeScreenShareOpener(accepted.keys.toTarget, session.sid);
      return true;
    } catch {
      delete session.start;
      this.owner.end(session, "handshake_failed");
      return false;
    }
  }

  /** Admits a proven primary session: skips prompt on a valid grant, or asks locally. */
  admitVerified(session: Session): void {
    session.cancelStage?.();
    const granted = !session.firstUse && this.deps.store.hasGrant(session.device.thumbprint);
    if (this.owner.turnedAway?.(session, !granted) === true) return;
    // A grant counts only for a device this machine has seen through a first use.
    if (granted) {
      session.outcome = "allowed_by_grant";
      return this.owner.goLive(session);
    }
    // Proof succeeded, but nobody has seen a prompt. Stay in proof so there is no strike.
    if (this.deps.capture.lockState?.() === "locked")
      return this.owner.end(session, "denied", "locked_no_grant");
    session.phase = "prompt";
    const expiresAt = this.deps.now() + SCREEN_SHARE_PROMPT_MS;
    session.cancelStage = this.deps.after(SCREEN_SHARE_PROMPT_MS, () =>
      this.owner.end(session, "prompt_timeout"),
    );
    this.showPrompt({ ...this.promptOf(session), stage: "ask", expiresAt });
    this.owner.sendState(session, { phase: "waiting_for_approval" });
    this.deps.changed();
  }

  proof(session: Session, body: Uint8Array): void {
    if (!this.verifyProof(session, body)) return;
    this.admitVerified(session);
  }

  private promptOf(session: Session): Omit<ScreenSharePromptView, "stage" | "expiresAt"> {
    const { claimedLabel } = session.device;
    return {
      sid: session.sid,
      ...who(session.device),
      ...(claimedLabel === undefined ? {} : { claimedLabel }),
      ...(session.firstUse && session.code !== undefined ? { code: session.code } : {}),
    };
  }

  confirm(session: Session, body: Record<string, unknown>): void {
    if (typeof body.code !== "string" || body.code.length > 32)
      return this.owner.end(session, "protocol_error");
    if (screenShareCodeMatches(body.code, session.code!)) {
      // Not kept: the next time is a first time again. Never a reason to refuse this one.
      this.deps.store.rememberDevice(session.device.thumbprint);
      return this.owner.goLive(session);
    }
    session.codeTriesLeft -= 1;
    if (session.codeTriesLeft <= 0) return this.owner.end(session, "wrong_code");
    return this.owner.sendState(session, { phase: "needs_code", triesLeft: session.codeTriesLeft });
  }

  askControl(session: Session, now: number): void {
    const { thumbprint, claimedLabel } = session.device;
    const control = session.control;
    if (this.deps.store.inCooldown(thumbprint) || control.asks >= SCREEN_SHARE_CONTROL_ASKS)
      return this.owner.sendControl(session, { mode: "viewing", reason: "asked_too_often" });
    control.asks += 1;
    control.authTries = 0;
    control.mode = "asking";
    const expiresAt = now + SCREEN_SHARE_PROMPT_MS;
    control.cancelAsk = this.deps.after(SCREEN_SHARE_PROMPT_MS, () =>
      this.refuseControl(session, "prompt_timeout", true),
    );
    this.showPrompt({
      sid: session.sid,
      ...who(session.device),
      ...(claimedLabel === undefined ? {} : { claimedLabel }),
      stage: "ask",
      kind: "control",
      expiresAt,
    });
    this.owner.sendControl(session, { mode: "asking" });
    this.deps.changed();
  }

  /** The control prompt's answer. Deny needs nothing; Always allow needs the system's authentication. */
  private async answerControlPrompt(
    session: Session,
    answer: "deny" | "once" | "always",
    unlock: boolean,
  ): Promise<void> {
    const control = session.control;
    if (answer === "deny") return this.refuseControl(session, "denied", true);
    // Control has no "once": the first time is the choice to allow it for good (D-05).
    if (answer !== "always" || control.mode !== "asking" || this.asking) return;
    control.mode = "authenticating";
    const { shortId, thumbprint } = session.device;
    const label = viewerName(session.device);
    const present = await this.personPresent(
      `always allow "${label}" (${shortId}) to control${unlock ? " and unlock" : ""} this Mac, also with nobody at it`,
      { action: "control", label, thumbprint, ...(unlock ? { unlock } : {}) },
    );
    // Denied, timed out, ended or asked about again while the dialog was up: the answer is for nothing.
    if (
      this.owner.current() !== session ||
      session.phase !== "live" ||
      control.mode !== "authenticating"
    )
      return;
    const withUnlock = unlock && present === "present";
    if (present !== "present" && present !== "without_unlock") {
      if (present === "absent") control.authTries += 1;
      if (control.authTries >= AUTHENTICATE_TRIES)
        return this.refuseControl(session, "denied", true);
      control.mode = "asking";
      return;
    }
    control.cancelAsk?.();
    delete control.cancelAsk;
    this.deps.prompt.hide();
    const prompt = this.promptVersion;
    const attempt = control.attempt + 1;
    await this.owner.start(session, withUnlock);
    // A control save failure downgrades this attempt to one session and skips
    // grantWithControl. Never replace a newer prompt with the old result.
    if (
      withUnlock &&
      this.owner.current() === session &&
      prompt === this.promptVersion &&
      control.attempt === attempt &&
      control.outcome === "allowed_once"
    )
      this.unlockSaveFailed(session);
  }

  refuseControl(session: Session, reason: ScreenShareControlReason, strike: boolean): void {
    if (this.owner.current() !== session) return;
    const control = session.control;
    if (control.mode !== "asking" && control.mode !== "authenticating") return;
    control.cancelAsk?.();
    delete control.cancelAsk;
    control.mode = "off";
    this.deps.prompt.hide();
    if (strike) this.deps.store.addStrike(session.device.thumbprint);
    this.owner.sendControl(session, { mode: "viewing", reason });
    this.deps.changed();
  }

  private unlockOwner(thumbprint: string) {
    return this.deps.store.controlGrants.find((grant) => grant.thumbprint === thumbprint);
  }

  /** 2101: the list says which device took this one's access back; nobody here pressed Remove. */
  private auditTakenBack(
    device: ScreenShareGrant | ScreenShareViewerDevice,
    by: ScreenShareTakenBackBy,
  ) {
    const at = new Date(this.deps.now()).toISOString();
    this.deps.store.recordAudit({
      id: `taken-back-${at}-${device.shortId}`,
      at,
      ...who(device),
      mode: "view",
      outcome: "refused",
      reason: "grant_removed",
      takenBackBy: by,
    });
  }

  private auditGrant(grant: ScreenShareGrant, on: boolean, login = false) {
    const { store, now } = this.deps;
    const at = new Date(now()).toISOString();
    const prefix = login ? SCREEN_SHARE_LOGIN_GRANT_ID_PREFIX : SCREEN_SHARE_UNLOCK_GRANT_ID_PREFIX;
    const base = `${prefix}${at}`;
    const event: ScreenShareAuditLockEvent = login
      ? on
        ? "login_grant_added"
        : "login_grant_removed"
      : on
        ? "unlock_grant_added"
        : "unlock_grant_removed";
    let id = base;
    for (let i = 1; store.audit.some((entry) => entry.id === id); i++) id = `${base}-${i}`;
    store.recordAudit({
      id,
      at,
      ...who(grant),
      mode: "view",
      outcome: on ? "allowed_always" : "refused",
      lock: [{ event, at }],
    });
  }

  private unlockSaveFailed(session: Session) {
    const duration = 15_000;
    this.showPrompt({
      sid: session.sid,
      ...who(session.device),
      stage: "ask",
      kind: "control",
      unlockSaveFailed: true,
      expiresAt: this.deps.now() + duration,
    });
    this.dismissNotice = this.deps.after(duration, () => this.deps.prompt.hide());
  }

  grantWithControl(session: Session) {
    if (!this.deps.store.addUnlockGrant(session.device.thumbprint))
      return this.unlockSaveFailed(session);
    this.deps.store.appendLockEvent(
      session.sid,
      "unlock_grant_added",
      new Date(this.deps.now()).toISOString(),
    );
    this.owner.changed(session.device.thumbprint, true);
  }

  async setUnlockGrant(thumbprint: string, on: boolean): Promise<boolean> {
    const { store } = this.deps;
    const version = ++this.version;
    const grant = this.unlockOwner(thumbprint);
    if (!grant) return false;
    const had = store.hasUnlockGrant(thumbprint);
    if (had === on) return true;
    if (on) {
      const reason = `allow "${viewerName(grant)}" (${grant.shortId}) to unlock this Mac at the lock screen`;
      if (
        (await this.personPresent(reason, {
          action: "unlock",
          label: viewerName(grant),
          thumbprint,
        })) !== "present" ||
        version !== this.version ||
        this.unlockOwner(thumbprint)?.grantedAt !== grant.grantedAt
      )
        return false;
    }
    const hadLogin = store.hasLoginGrant(thumbprint);
    const saved = on ? store.addUnlockGrant(thumbprint) : store.removeUnlockGrant(thumbprint);
    if (saved) this.auditGrant(grant, on);
    // 2018: the login screen rests on unlock and went with it.
    if (saved && !on && hadLogin) this.auditGrant(grant, false, true);
    if (saved || !on) this.owner.changed(thumbprint, on);
    this.deps.changed();
    return saved;
  }

  /** 2018, Linux: the login screen for one device, which must hold a control and an unlock grant. */
  async setLoginGrant(thumbprint: string, on: boolean): Promise<boolean> {
    const { store } = this.deps;
    const version = ++this.version;
    const grant = this.unlockOwner(thumbprint);
    if (!grant || this.deps.system === undefined) return false;
    if (store.hasLoginGrant(thumbprint) === on) return true;
    if (on) {
      if (!store.hasUnlockGrant(thumbprint)) return false;
      const label = viewerName(grant);
      const { shortId } = grant;
      if (
        (await this.personPresent(`allow "${label}" (${shortId}) to use the login screen`, {
          action: "login",
          label,
          thumbprint,
        })) !== "present" ||
        version !== this.version ||
        this.unlockOwner(thumbprint)?.grantedAt !== grant.grantedAt
      )
        return false;
    }
    const saved = on ? store.addLoginGrant(thumbprint) : store.removeLoginGrant(thumbprint);
    if (saved) this.auditGrant(grant, on, true);
    if (!on) this.owner.loginChanged?.(thumbprint);
    this.deps.changed();
    return saved;
  }
}
