import {
  decodeScreenShareJson,
  encodeScreenShareWireJson,
  packScreenShareUnlock,
  SCREEN_SHARE_RECORD,
  SCREEN_SHARE_SILENCE_MS,
  SCREEN_SHARE_TAKEOVER_TTL_MS,
  SCREEN_SHARE_WIRE,
} from "@specweave-studio/contracts";
import {
  answerScreenShareChallenge,
  makeScreenShareOpener,
  startScreenShareViewer,
} from "@specweave-studio/shared/screenShareChannel";
import { deviceShortIdOfThumbprint } from "@specweave-studio/shared/deviceShortId";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  connect,
  ENV,
  live,
  makeDevice,
  rig,
  settle,
  SID,
  SID2,
  SID3,
  type Device,
  type Rig,
} from "./screenShareSession.testkit.ts";

function grantView(r: Rig, d: Device) {
  r.store.rememberDevice(d.device.thumbprint);
  r.store.addGrant({
    thumbprint: d.device.thumbprint,
    label: d.device.label,
    shortId: d.device.shortId,
  });
}

function grantControl(r: Rig, d: Device) {
  grantView(r, d);
  r.store.addControlGrant({
    thumbprint: d.device.thumbprint,
    label: d.device.label,
    shortId: d.device.shortId,
  });
}

function nextStop(r: Rig): Promise<void> {
  const gate = deferred();
  r.control.onStop = () => {
    r.control.onStop = null;
    gate.resolve();
  };
  return gate.promise;
}

function requireTakeOver(
  state: { readonly phase: string; readonly takeOver?: string } | undefined,
): string {
  expect(state?.phase).toBe("ended");
  expect(state?.takeOver).toBeDefined();
  return state!.takeOver!;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("screen share slot priority and takeover (2090)", () => {
  it("auto-preempts an unanswered pending ask when an approved device connects, with zero strike", async () => {
    const r = rig();
    const unapproved = await makeDevice("M4");
    const approved = await makeDevice("M5");
    grantControl(r, approved);

    const first = (await connect(r, unapproved, { sid: SID }))!;
    expect(first.states).toEqual([{ phase: "waiting_for_approval" }]);
    expect(r.state.promptVisible).toBe(true);

    const second = (await connect(r, approved, { sid: SID2 }))!;
    await first.drain();

    // Unapproved pending ask was preempted cleanly with no strike.
    expect(first.states.at(-1)).toEqual({
      phase: "ended",
      reason: "busy",
      busy: "preempted",
    });
    expect(r.store.inCooldown(unapproved.device.thumbprint)).toBe(false);
    expect(r.closes).toContainEqual({ sid: SID, reason: "busy" });

    // Approved viewer is live with the banner up and the old prompt hidden.
    expect(second.states.at(-1)?.phase).toBe("live");
    expect(r.state.promptVisible).toBe(false);
    expect(r.state.bannerVisible).toBe(true);
    expect(r.sessions.active()?.label).toBe("M5");
  });

  it("never disturbs an incumbent when a challenger fails proof (proof before preemption)", async () => {
    const r = rig();
    const unapproved = await makeDevice("M4");
    const approved = await makeDevice("M5");
    const attacker = await makeDevice("Attacker");
    grantControl(r, approved);

    const first = (await connect(r, unapproved, { sid: SID }))!;
    expect(r.state.promptVisible).toBe(true);

    // Attacker claims approved device's thumbprint but signs with a different key.
    const failed = await connect(
      r,
      { ...attacker, device: approved.device },
      { sid: SID2, onRecord: false },
    );
    expect(failed).toBeNull();
    expect(r.closes).toEqual([{ sid: SID2, reason: "handshake_failed" }]);

    // Incumbent's prompt is still visible and can still be approved normally.
    expect(r.state.promptVisible).toBe(true);
    await r.sessions.answerPrompt(SID, "once");
    await first.drain();
    expect(first.states.at(-1)?.phase).toBe("live");
  });

  it("protects an active authenticating dialog and first-use code entry from preemption", async () => {
    // 1. Authenticating (OS dialog up)
    {
      const r = rig();
      const unapproved = await makeDevice("M4");
      const approved = await makeDevice("M5");
      grantControl(r, approved);

      const authGate = deferred<boolean>();
      r.state.auth = () => authGate.promise;

      const first = (await connect(r, unapproved, { sid: SID }))!;
      const answerPromise = r.sessions.answerPrompt(SID, "once");

      const challenger = (await connect(r, approved, { sid: SID2 }))!;
      expect(challenger.states).toEqual([{ phase: "ended", reason: "busy", busy: "approving" }]);
      expect(r.closes).toEqual([{ sid: SID2, reason: "busy" }]);

      // Finish authentication and confirm incumbent goes live.
      authGate.resolve(true);
      await answerPromise;
      await first.drain();
      expect(first.states.at(-1)?.phase).toBe("live");
    }

    // 2. First-use 6-digit code stage
    {
      const r = rig();
      const firstUse = await makeDevice("New phone");
      const approved = await makeDevice("M5");
      grantControl(r, approved);

      const first = (await connect(r, firstUse, { sid: SID, knowsMachine: false }))!;
      await r.sessions.answerPrompt(SID, "once");
      await first.drain();
      expect(first.states.at(-1)?.phase).toBe("needs_code");

      const challenger = (await connect(r, approved, { sid: SID2 }))!;
      expect(challenger.states).toEqual([{ phase: "ended", reason: "busy", busy: "approving" }]);
      expect(r.closes).toEqual([{ sid: SID2, reason: "busy" }]);

      // Incumbent finishes entering code and goes live.
      await first.tell(SCREEN_SHARE_RECORD.confirmCode, { code: first.code });
      expect(first.states.at(-1)?.phase).toBe("live");
    }
  });

  it("enforces the grant tier matrix against a healthy live viewer and offers takeOver only to eligible peers", async () => {
    const r = rig();
    const onceDev = await makeDevice("Once laptop");
    const viewOnly = await makeDevice("View iPad");
    const controlA = await makeDevice("M5");
    const controlB = await makeDevice("M4 Pro");
    const unapproved = await makeDevice("Guest");
    grantView(r, viewOnly);
    grantControl(r, controlA);
    grantControl(r, controlB);

    // Case A: live allowed_once (tier 0)
    const liveOnce = await live(r, onceDev);

    // Unapproved challenger (tier 0) -> viewing, NO takeOver
    const guestAttempt = (await connect(r, unapproved, { sid: SID2 }))!;
    expect(guestAttempt.states).toEqual([{ phase: "ended", reason: "busy", busy: "viewing" }]);

    // View-only challenger (tier 1 > 0) -> viewing, WITH takeOver
    const viewAttempt = (await connect(r, viewOnly, { sid: SID3 }))!;
    expect(viewAttempt.states).toHaveLength(1);
    const viewEnd = viewAttempt.states[0]!;
    expect(viewEnd.phase === "ended" && viewEnd.reason === "busy" && viewEnd.busy).toBe("viewing");
    const viewToken = viewEnd.phase === "ended" ? viewEnd.takeOver : undefined;
    expect(viewToken).toBeDefined();

    // End onceDev cleanly, start controlA (tier 2)
    r.sessions.closed(liveOnce.sid);
    await settle(r);

    const liveControl = (await connect(r, controlA, { sid: SID }))!;
    expect(liveControl.states.at(-1)?.phase).toBe("live");

    // View-only challenger (tier 1 < 2) -> viewing, NO takeOver
    const lowerAttempt = (await connect(r, viewOnly, { sid: SID2 }))!;
    expect(lowerAttempt.states).toEqual([{ phase: "ended", reason: "busy", busy: "viewing" }]);

    // Equal control challenger (tier 2 >= 2) -> viewing, WITH takeOver
    const equalAttempt = (await connect(r, controlB, { sid: SID3 }))!;
    const equalEnd = equalAttempt.states[0]!;
    expect(equalEnd.phase === "ended" && equalEnd.busy).toBe("viewing");
    expect(equalEnd.phase === "ended" ? equalEnd.takeOver : undefined).toBeDefined();
  });

  it("honors a valid signed takeOver token and rejects replay, expiry, wrong device, wrong incumbent, and revoked grants", async () => {
    const r = rig();
    const inc1 = await makeDevice("Incumbent 1");
    const inc2 = await makeDevice("Incumbent 2");
    const chalA = await makeDevice("Challenger A");
    const chalB = await makeDevice("Challenger B");
    grantView(r, inc1);
    grantView(r, inc2);
    grantControl(r, chalA);
    grantControl(r, chalB);

    const s1 = (await connect(r, inc1, { sid: SID }))!;
    expect(s1.states.at(-1)?.phase).toBe("live");

    // 1. Obtain a takeover token for chalA against s1
    const offer = (await connect(r, chalA, { sid: SID2 }))!;
    const tokenA = requireTakeOver(offer.states[0]);

    // 2. Wrong device (chalB) cannot use chalA's token
    const crossDevice = (await connect(r, chalB, { sid: SID3, takeOver: tokenA }))!;
    expect(crossDevice.states[0]?.phase).toBe("ended");
    await s1.drain();
    expect(s1.states.at(-1)?.phase).toBe("live");
    expect(r.sessions.active()?.label).toBe("Incumbent 1");

    // 3. Expired token is rejected after TTL (fresh token offered instead)
    await r.advance(SCREEN_SHARE_TAKEOVER_TTL_MS + 1);
    // Keep incumbent alive before expiry test
    await s1.tell(SCREEN_SHARE_RECORD.frameReceived, { seq: 0 });
    const expired = (await connect(r, chalA, { sid: SID2, takeOver: tokenA }))!;
    expect(expired.states[0]?.phase).toBe("ended");
    const freshToken = requireTakeOver(expired.states[0]);
    expect(freshToken).not.toBe(tokenA);

    // 4. Happy path: chalA uses freshToken and takes over cleanly
    const taken = (await connect(r, chalA, { sid: SID3, takeOver: freshToken }))!;
    await s1.drain();
    expect(s1.states.at(-1)).toEqual({
      phase: "ended",
      reason: "busy",
      busy: "preempted",
    });
    expect(taken.states.at(-1)?.phase).toBe("live");
    expect(r.sessions.active()?.label).toBe("Challenger A");

    // 5. Replaying freshToken against the new incumbent fails
    const replay = (await connect(r, chalA, { sid: SID2, takeOver: freshToken }))!;
    expect(replay.states[0]?.phase).toBe("ended");
    await taken.drain();
    expect(taken.states.at(-1)?.phase).toBe("live");
    expect(r.sessions.active()?.label).toBe("Challenger A");

    // 6. Wrong incumbent: token issued against `taken` becomes invalid once `taken` ends and `inc2` connects
    const offerForB = (await connect(r, chalB, { sid: SID2 }))!;
    const tokenForTaken = requireTakeOver(offerForB.states[0]);

    r.sessions.closed(taken.sid);
    await settle(r);
    const s2 = (await connect(r, inc2, { sid: SID }))!;
    expect(s2.states.at(-1)?.phase).toBe("live");

    const staleIncumbent = (await connect(r, chalB, { sid: SID3, takeOver: tokenForTaken }))!;
    expect(staleIncumbent.states[0]?.phase).toBe("ended");
    await s2.drain();
    expect(s2.states.at(-1)?.phase).toBe("live");
    expect(r.sessions.active()?.label).toBe("Incumbent 2");

    // 7. Revoking challenger's grant invalidates its issued token even if re-granted immediately
    const offerBeforeRevoke = (await connect(r, chalB, { sid: SID2 }))!;
    const revokedToken = requireTakeOver(offerBeforeRevoke.states[0]);
    r.sessions.removeGrant(chalB.device.thumbprint);
    const afterRevoke = (await connect(r, chalB, { sid: SID3, takeOver: revokedToken }))!;
    expect(afterRevoke.states).toEqual([{ phase: "ended", reason: "busy", busy: "viewing" }]);
    // Even after re-granting control, the pre-revocation token was cleared by revokeDevice and cannot evict s2
    grantControl(r, chalB);
    const replayAfterRegrant = (await connect(r, chalB, { sid: SID2, takeOver: revokedToken }))!;
    expect(replayAfterRegrant.states[0]?.phase).toBe("ended");
    await s2.drain();
    expect(s2.states.at(-1)?.phase).toBe("live");
    expect(r.sessions.active()?.label).toBe("Incumbent 2");
  });

  it("reaps a stale live viewer (>120s silent) immediately without bypassing consent for unapproved challengers", async () => {
    // 1. Approved challenger reaps stale incumbent mid-silence before next tick and goes live
    {
      const r = rig();
      const inc = await makeDevice("Stale laptop");
      const approved = await makeDevice("M5");
      grantControl(r, inc);
      grantControl(r, approved);

      const s1 = (await connect(r, inc, { sid: SID }))!;
      expect(s1.states.at(-1)?.phase).toBe("live");

      // Advance past SCREEN_SHARE_SILENCE_MS (between frame ticks so incumbent is still live & stale)
      await r.advance(SCREEN_SHARE_SILENCE_MS + 100);
      await s1.drain();
      expect(s1.states.at(-1)?.phase).toBe("live");

      const s2 = (await connect(r, approved, { sid: SID2 }))!;
      await s1.drain();
      expect(s1.states.at(-1)).toEqual({ phase: "ended", reason: "viewer_silent" });
      expect(s2.states.at(-1)?.phase).toBe("live");
    }

    // 2. Unapproved challenger triggering stale reap still must go through consent prompt
    {
      const r = rig();
      const inc = await makeDevice("Stale viewer");
      const guest = await makeDevice("Guest");
      grantControl(r, inc);

      const s1 = (await connect(r, inc, { sid: SID }))!;
      expect(s1.states.at(-1)?.phase).toBe("live");

      await r.advance(SCREEN_SHARE_SILENCE_MS + 100);
      await s1.drain();
      expect(s1.states.at(-1)?.phase).toBe("live");

      const s2 = (await connect(r, guest, { sid: SID2 }))!;
      await s1.drain();
      expect(s1.states.at(-1)).toEqual({ phase: "ended", reason: "viewer_silent" });
      expect(s2.states).toEqual([{ phase: "waiting_for_approval" }]);
      expect(r.state.promptVisible).toBe(true);
    }
  });

  it("serializes helper teardown and viewer admission across takeover, and rejects concurrent challengers", async () => {
    let admitted = 0;
    const r = rig({
      control: true,
      admitViewer: () => {
        if (admitted > 0) return null;
        admitted += 1;
        let released = false;
        return () => {
          if (!released) {
            released = true;
            admitted -= 1;
          }
        };
      },
    });

    const inc = await makeDevice("Incumbent");
    const chal = await makeDevice("M5");
    const bystander = await makeDevice("Bystander");
    grantControl(r, inc);
    grantControl(r, chal);
    grantControl(r, bystander);

    const s1 = (await connect(r, inc, { sid: SID }))!;
    await s1.tell(SCREEN_SHARE_RECORD.controlRequest, {});
    expect(r.control.starts).toBe(1);

    // Get takeover token for chal
    const offer = (await connect(r, chal, { sid: SID2 }))!;
    const token = requireTakeOver(offer.states[0]);

    // Hold helper exit while takeover runs
    const exitGate = deferred();
    r.control.heldExit = exitGate.promise;

    // Start takeover and wait until incumbent helper stop is called and suspended on exitGate
    const stopped = nextStop(r);
    const takeoverPromise = connect(r, chal, { sid: SID3, takeOver: token });
    await stopped;

    // Update fence must be refused while promotion is in flight
    expect(r.sessions.fenceForUpdate()).toBeNull();
    // Another challenger opening during promotion is refused immediately
    r.sessions.opened("3f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9", ENV, bystander.device);
    expect(r.closes).toContainEqual({
      sid: "3f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9",
      reason: "busy",
    });

    // Release helper exit -> incumbent releaseViewer runs -> challenger admitted -> live!
    exitGate.resolve();
    const s2 = (await takeoverPromise)!;
    expect(s2.states.at(-1)?.phase).toBe("live");
    expect(admitted).toBe(1);
    expect(r.sessions.active()?.label).toBe("M5");
  });

  it("aborts takeover cleanly if challenger grant is revoked during helper teardown", async () => {
    const r = rig({ control: true });
    const inc = await makeDevice("Incumbent");
    const chal = await makeDevice("M5");
    grantControl(r, inc);
    grantControl(r, chal);

    const s1 = (await connect(r, inc, { sid: SID }))!;
    await s1.tell(SCREEN_SHARE_RECORD.controlRequest, {});

    const offer = (await connect(r, chal, { sid: SID2 }))!;
    const token = requireTakeOver(offer.states[0]);

    const exitGate = deferred();
    r.control.heldExit = exitGate.promise;

    const stopped = nextStop(r);
    const takeoverPromise = connect(r, chal, { sid: SID3, takeOver: token });
    await stopped;

    // Revoke challenger's grant while incumbent helper is still exiting
    r.sessions.removeGrant(chal.device.thumbprint);
    exitGate.resolve();

    const s2 = (await takeoverPromise)!;
    expect(s2.states.at(-1)).toEqual({ phase: "ended", reason: "grant_removed" });
    expect(r.sessions.active()).toBeNull();
    expect(r.sessions.status().busy).toBe(false);
  });

  it("respects Jarvis viewerBusy/admitViewer exclusion and Linux front-screen checks on promotion", async () => {
    // 1. Jarvis grabs screen during helper teardown -> promotion refused with busy
    {
      let jarvisActive = false;
      let admitted = 0;
      const r = rig({
        control: true,
        viewerBusy: () => jarvisActive,
        admitViewer: () => {
          if (jarvisActive || admitted > 0) return null;
          admitted += 1;
          return () => {
            admitted -= 1;
          };
        },
      });
      const inc = await makeDevice("Incumbent");
      const chal = await makeDevice("M5");
      grantControl(r, inc);
      grantControl(r, chal);

      const s1 = (await connect(r, inc, { sid: SID }))!;
      await s1.tell(SCREEN_SHARE_RECORD.controlRequest, {});
      const offer = (await connect(r, chal, { sid: SID2 }))!;
      const token = requireTakeOver(offer.states[0]);

      const exitGate = deferred();
      r.control.heldExit = exitGate.promise;
      const stopped = nextStop(r);
      const takeoverPromise = connect(r, chal, { sid: SID3, takeOver: token });
      await stopped;

      jarvisActive = true;
      exitGate.resolve();
      const s2 = (await takeoverPromise)!;
      expect(s2.states.at(-1)).toEqual({ phase: "ended", reason: "busy" });
      expect(r.sessions.active()).toBeNull();
    }

    // 2. Linux front screen switched to "other" -> promoted challenger is turned away with other_session
    {
      let front: "desktop" | "lock" | "login" | "other" | "none" = "desktop";
      const r = rig({
        system: {
          platform: "linux",
          features: [],
          front: () => front,
          noDisplay: () => false,
          openedRemotely: () => false,
          bannerWaitMs: () => 2_000,
        },
      });
      const makeLinuxDevice = async (label: string) => {
        const d = await makeDevice(label);
        return {
          ...d,
          device: {
            ...d.device,
            shortId: deviceShortIdOfThumbprint(d.device.thumbprint) ?? d.device.shortId,
          },
        };
      };
      const inc = await makeLinuxDevice("M4");
      const chal = await makeLinuxDevice("M5");
      grantControl(r, chal);

      await connect(r, inc, { sid: SID });
      expect(r.state.promptVisible).toBe(true);

      front = "other";
      const s2 = (await connect(r, chal, { sid: SID2 }))!;
      expect(s2.states.at(-1)).toEqual({
        phase: "ended",
        reason: "busy",
        block: "other_session",
      });
      expect(r.sessions.active()).toBeNull();
    }
  });

  it("ranks a first-use live controller by its grants rather than tier 0 (review High #1)", async () => {
    const r = rig({ control: true });
    const firstUseCtrl = await makeDevice("New M5");
    const viewOnly = await makeDevice("View iPad");
    grantView(r, viewOnly);

    // First-use device approved Always + 6-digit code, then granted Always allow control.
    const inc = (await connect(r, firstUseCtrl, { sid: SID, knowsMachine: false }))!;
    await r.sessions.answerPrompt(SID, "always");
    await inc.drain();
    expect(inc.states.at(-1)?.phase).toBe("needs_code");
    await inc.tell(SCREEN_SHARE_RECORD.confirmCode, { code: inc.code });
    expect(inc.states.at(-1)?.phase).toBe("live");
    await inc.tell(SCREEN_SHARE_RECORD.controlRequest, {});
    await r.sessions.answerPrompt(SID, "always");
    await inc.drain();
    expect(r.store.hasControlGrant(firstUseCtrl.device.thumbprint)).toBe(true);

    // View-only challenger (tier 1) must NOT receive a takeOver token against tier-2 first-use controller.
    const lower = (await connect(r, viewOnly, { sid: SID2 }))!;
    expect(lower.states).toEqual([{ phase: "ended", reason: "busy", busy: "viewing" }]);
    await inc.drain();
    expect(inc.states.at(-1)?.phase).toBe("live");
    expect(r.sessions.active()?.label).toBe("New M5");
  });

  it("never preempts an in-flight remote unlock, even with a valid takeOver token (review High #2)", async () => {
    const r = rig({ control: true, lockScreen: true });
    const inc = await makeDevice("M5");
    const chal = await makeDevice("M4 Pro");
    const incLinked = {
      ...inc,
      device: { ...inc.device, kind: "connect" as const, linked: true as const },
    };
    grantControl(r, incLinked);
    r.store.addUnlockGrant(incLinked.device.thumbprint);
    grantControl(r, chal);

    r.state.lockState = "locked";
    r.state.grabs.push({ kind: "locked" });
    const s1 = (await connect(r, incLinked, { sid: SID }))!;
    await s1.tell(SCREEN_SHARE_RECORD.viewport, {
      picture: "auto",
      width: 1200,
      height: 800,
      lockScreen: true,
    });
    await s1.tell(SCREEN_SHARE_RECORD.controlRequest, {});

    // Challenger obtains a valid takeover token before unlock starts.
    const offer = (await connect(r, chal, { sid: SID2 }))!;
    const token = requireTakeOver(offer.states[0]);

    // Hold unlock in flight so lock.hasPending() is true.
    const unlockGate = deferred<{ ok: boolean; reason?: "wrong_password" }>();
    r.control.heldUnlock = unlockGate.promise;
    const unlockBytes = packScreenShareUnlock("fixture");
    if (typeof unlockBytes === "string") throw new Error(unlockBytes);
    const unlockPromise = s1.tellBytes(SCREEN_SHARE_RECORD.unlock, unlockBytes);
    await vi.waitFor(() => expect(r.control.unlocks).toHaveLength(1));

    // Run challenger handshake while unlock is still pending (cannot await sessions.idle() until unlock finishes).
    const start = startScreenShareViewer({
      mode: "view",
      deviceJwk: chal.jwk,
      knowsMachine: true,
    });
    r.sessions.opened(SID3, ENV, chal.device);
    r.sessions.received(SID3, encodeScreenShareWireJson(SCREEN_SHARE_WIRE.hello, start.hello));
    await vi.waitFor(() =>
      expect((r.sentBySid.get(SID3) ?? []).some((m) => m[0] === SCREEN_SHARE_WIRE.challenge)).toBe(
        true,
      ),
    );
    const challengeMsg = (r.sentBySid.get(SID3) ?? []).find(
      (m) => m[0] === SCREEN_SHARE_WIRE.challenge,
    )!;
    const answer = await answerScreenShareChallenge({
      start,
      challenge: decodeScreenShareJson(challengeMsg.subarray(1)),
      environmentId: ENV,
      sessionId: SID3,
      pinnedMachineKey: r.store.machineKey.publicKey,
      nowEpochSeconds: Math.floor(r.now() / 1000),
      takeOver: token,
      sign: chal.sign,
    });
    r.sessions.received(SID3, encodeScreenShareWireJson(SCREEN_SHARE_WIRE.proof, answer.proof));
    await vi.waitFor(() => expect(r.closes).toContainEqual({ sid: SID3, reason: "busy" }));
    const opener = makeScreenShareOpener(answer.keys.toViewer, SID3);
    const sealed = (r.sentBySid.get(SID3) ?? []).find((m) => m[0] === SCREEN_SHARE_WIRE.sealed)!;
    const rec = await opener.open(sealed.subarray(1));
    expect(decodeScreenShareJson(rec.data)).toEqual({
      phase: "ended",
      reason: "busy",
      busy: "approving",
    });
    expect(r.sessions.active()?.label).toBe("M5");

    // Finish unlock cleanly for the incumbent; afterward, the unconsumed token can still take over.
    unlockGate.resolve({ ok: true });
    await unlockPromise;
    r.state.lockState = "unlocked";
    await r.advance(5_000);
    await s1.drain();
    expect(r.sessions.active()?.label).toBe("M5");

    const afterUnlockPromise = connect(r, chal, { sid: SID2, takeOver: token });
    await vi.waitFor(() => expect(r.control.relocks).toBe(1));
    r.state.lockState = "locked";
    await r.advance(2_000);
    const afterUnlock = (await afterUnlockPromise)!;
    await s1.drain();
    expect(s1.states.at(-1)).toEqual({ phase: "ended", reason: "busy", busy: "preempted" });
    expect(afterUnlock.states.at(-1)?.phase).toBe("live");
    expect(r.sessions.active()?.label).toBe("M4 Pro");
  });

  it("checks Linux login/front/noDisplay admissibility before offering tokens or evicting incumbents (review Medium #3)", async () => {
    let front: "desktop" | "lock" | "login" | "other" | "none" = "login";
    let noDisplay = false;
    const r = rig({
      control: true,
      lockScreen: true,
      system: {
        platform: "linux",
        features: [],
        front: () => front,
        noDisplay: () => noDisplay,
        openedRemotely: () => false,
        bannerWaitMs: () => 2_000,
      },
    });
    const makeLinuxDevice = async (label: string) => {
      const d = await makeDevice(label);
      return {
        ...d,
        device: {
          ...d.device,
          kind: "connect" as const,
          linked: true as const,
          shortId: deviceShortIdOfThumbprint(d.device.thumbprint) ?? d.device.shortId,
        },
      };
    };
    const loginAllowed = await makeLinuxDevice("M5");
    const noLoginGrant = await makeLinuxDevice("M4");
    grantControl(r, loginAllowed);
    r.store.addUnlockGrant(loginAllowed.device.thumbprint);
    r.store.addLoginGrant(loginAllowed.device.thumbprint);
    grantControl(r, noLoginGrant);
    r.store.addUnlockGrant(noLoginGrant.device.thumbprint);

    const inc = (await connect(r, loginAllowed, { sid: SID }))!;
    expect(inc.states.at(-1)?.phase).toBe("live");

    // 1. At login screen, challenger without login grant is refused with login_screen and NO token.
    const refusedLogin = (await connect(r, noLoginGrant, { sid: SID2 }))!;
    expect(refusedLogin.states).toEqual([
      { phase: "ended", reason: "denied", block: "login_screen" },
    ]);
    await inc.drain();
    expect(inc.states.at(-1)?.phase).toBe("live");
    expect(r.sessions.active()?.label).toBe("M5");

    // 2. When front is "none", challenger is refused with other_session without evicting live incumbent.
    front = "none";
    const refusedNone = (await connect(r, noLoginGrant, { sid: SID3 }))!;
    expect(refusedNone.states).toEqual([
      { phase: "ended", reason: "busy", block: "other_session" },
    ]);
    await inc.drain();
    expect(r.sessions.active()?.label).toBe("M5");

    // 3. When noDisplay() is true, challenger is refused with no_display without evicting incumbent.
    front = "desktop";
    noDisplay = true;
    const refusedNoDisplay = (await connect(r, noLoginGrant, { sid: SID2 }))!;
    expect(refusedNoDisplay.states).toEqual([
      { phase: "ended", reason: "unsupported", block: "no_display" },
    ]);
    await inc.drain();
    expect(r.sessions.active()?.label).toBe("M5");
  });

  it("honors local banner Stop while a takeover promotion is awaiting helper teardown (review Medium #4)", async () => {
    const r = rig({ control: true });
    const inc = await makeDevice("Incumbent");
    const chal = await makeDevice("M5");
    grantControl(r, inc);
    grantControl(r, chal);

    const s1 = (await connect(r, inc, { sid: SID }))!;
    await s1.tell(SCREEN_SHARE_RECORD.controlRequest, {});
    const offer = (await connect(r, chal, { sid: SID2 }))!;
    const token = requireTakeOver(offer.states[0]);

    const exitGate = deferred();
    r.control.heldExit = exitGate.promise;
    const stopped = nextStop(r);
    const takeoverPromise = connect(r, chal, { sid: SID3, takeOver: token });
    await stopped;

    // Local person clicks Stop on the banner while promotion is suspended on helper teardown.
    r.sessions.stop();
    exitGate.resolve();

    const s2 = (await takeoverPromise)!;
    expect(s2.states.at(-1)).toEqual({ phase: "ended", reason: "stopped_at_machine" });
    expect(r.sessions.active()).toBeNull();
    expect(r.sessions.status().busy).toBe(false);
  });

  it("enforces host challenger caps, protects live control auth, and promotes if incumbent ends mid-handshake", async () => {
    // 1. Live control authenticating -> busy: "approving" without token
    {
      const r = rig({ control: true });
      const inc = await makeDevice("View Incumbent");
      const chal = await makeDevice("M5");
      grantView(r, inc);
      grantControl(r, chal);

      const authGate = deferred<boolean>();
      r.state.auth = () => authGate.promise;

      const s1 = (await connect(r, inc, { sid: SID }))!;
      await s1.tell(SCREEN_SHARE_RECORD.controlRequest, {});
      const controlAuth = r.sessions.answerPrompt(SID, "always");

      const blocked = (await connect(r, chal, { sid: SID2 }))!;
      expect(blocked.states).toEqual([{ phase: "ended", reason: "busy", busy: "approving" }]);

      authGate.resolve(true);
      await controlAuth;
      await s1.drain();
      expect(r.sessions.active()?.label).toBe("View Incumbent");
    }

    // 2. Host challenger cap (max 2 concurrent challengers) + promotion after incumbent ends mid-handshake
    {
      const r = rig();
      const inc = await makeDevice("Incumbent");
      const chal1 = await makeDevice("Chal 1");
      const chal2 = await makeDevice("Chal 2");
      const chal3 = await makeDevice("Chal 3");
      grantControl(r, inc);
      grantControl(r, chal1);
      grantControl(r, chal2);
      grantControl(r, chal3);

      const s1 = (await connect(r, inc, { sid: SID }))!;
      expect(s1.states.at(-1)?.phase).toBe("live");

      const sidC1 = "11111111-1111-4111-8111-111111111111";
      const sidC2 = "22222222-2222-4222-8222-222222222222";
      const sidC3 = "33333333-3333-4333-8333-333333333333";
      r.sessions.opened(sidC1, ENV, chal1.device);
      r.sessions.opened(sidC2, ENV, chal2.device);
      // 3rd challenger exceeds SCREEN_SHARE_HOST_MAX_CHALLENGERS (2) and is closed immediately
      r.sessions.opened(sidC3, ENV, chal3.device);
      expect(r.closes).toContainEqual({ sid: sidC3, reason: "busy" });

      // Close sidC2, then let incumbent end while sidC1 is mid-handshake (before proof) -> real idle promotion.
      r.sessions.closed(sidC2);
      const start = startScreenShareViewer({
        mode: "view",
        deviceJwk: chal1.jwk,
        knowsMachine: true,
      });
      r.sessions.received(sidC1, encodeScreenShareWireJson(SCREEN_SHARE_WIRE.hello, start.hello));
      await settle(r);
      const challengeMsg = (r.sentBySid.get(sidC1) ?? []).find(
        (m) => m[0] === SCREEN_SHARE_WIRE.challenge,
      )!;
      const answer = await answerScreenShareChallenge({
        start,
        challenge: decodeScreenShareJson(challengeMsg.subarray(1)),
        environmentId: ENV,
        sessionId: sidC1,
        pinnedMachineKey: r.store.machineKey.publicKey,
        nowEpochSeconds: Math.floor(r.now() / 1000),
        sign: chal1.sign,
      });

      // Incumbent disconnects before chal1's proof arrives -> proofChallenger takes the `idle` branch.
      r.sessions.closed(s1.sid);
      await settle(r);
      r.sessions.received(sidC1, encodeScreenShareWireJson(SCREEN_SHARE_WIRE.proof, answer.proof));
      await settle(r);

      const opener = makeScreenShareOpener(answer.keys.toViewer, sidC1);
      const sealed = (r.sentBySid.get(sidC1) ?? []).find((m) => m[0] === SCREEN_SHARE_WIRE.sealed)!;
      const rec = await opener.open(sealed.subarray(1));
      expect(decodeScreenShareJson(rec.data)).toMatchObject({ phase: "live" });
      expect(r.sessions.active()?.label).toBe("Chal 1");
    }
  });

  it("ranks an allowed_once incumbent with a stored control grant as tier 2 (review round 2 Medium)", async () => {
    const r = rig({ control: true });
    const onceCtrl = await makeDevice("Once Controller");
    const viewOnly = await makeDevice("View iPad");
    grantView(r, viewOnly);

    const inc = await live(r, onceCtrl);
    await inc.tell(SCREEN_SHARE_RECORD.controlRequest, {});
    await r.sessions.answerPrompt(SID, "always");
    await inc.drain();
    expect(r.store.hasControlGrant(onceCtrl.device.thumbprint)).toBe(true);

    // View-only challenger (tier 1) must NOT receive a takeOver token against a live controller.
    const lower = (await connect(r, viewOnly, { sid: SID2 }))!;
    expect(lower.states).toEqual([{ phase: "ended", reason: "busy", busy: "viewing" }]);
    await inc.drain();
    expect(inc.states.at(-1)?.phase).toBe("live");
    expect(r.sessions.active()?.label).toBe("Once Controller");
  });

  it("ends handshaking challengers on banner Stop and on removeGrant for that device (review round 2 Lows)", async () => {
    // 1. Banner Stop ends an approved challenger still in its handshake so it cannot go live after Stop.
    {
      const r = rig();
      const inc = await makeDevice("Incumbent");
      const chal = await makeDevice("M5");
      grantControl(r, inc);
      grantControl(r, chal);

      await connect(r, inc, { sid: SID });
      const start = startScreenShareViewer({
        mode: "view",
        deviceJwk: chal.jwk,
        knowsMachine: true,
      });
      r.sessions.opened(SID2, ENV, chal.device);
      r.sessions.received(SID2, encodeScreenShareWireJson(SCREEN_SHARE_WIRE.hello, start.hello));
      await settle(r);
      const challengeMsg = (r.sentBySid.get(SID2) ?? []).find(
        (m) => m[0] === SCREEN_SHARE_WIRE.challenge,
      )!;
      const answer = await answerScreenShareChallenge({
        start,
        challenge: decodeScreenShareJson(challengeMsg.subarray(1)),
        environmentId: ENV,
        sessionId: SID2,
        pinnedMachineKey: r.store.machineKey.publicKey,
        nowEpochSeconds: Math.floor(r.now() / 1000),
        sign: chal.sign,
      });

      r.sessions.stop();
      await settle(r);
      expect(r.closes).toContainEqual({ sid: SID2, reason: "stopped_at_machine" });

      // Late proof after Stop is ignored and never brings the challenger live.
      r.sessions.received(SID2, encodeScreenShareWireJson(SCREEN_SHARE_WIRE.proof, answer.proof));
      await settle(r);
      expect(r.sessions.active()).toBeNull();
    }

    // 2. removeGrant ends a handshaking challenger for the same device so it cannot keep firstUse=false.
    {
      const r = rig();
      const dev = await makeDevice("M5");
      grantControl(r, dev);

      await connect(r, dev, { sid: SID });
      const start = startScreenShareViewer({
        mode: "view",
        deviceJwk: dev.jwk,
        knowsMachine: true,
      });
      r.sessions.opened(SID2, ENV, dev.device);
      r.sessions.received(SID2, encodeScreenShareWireJson(SCREEN_SHARE_WIRE.hello, start.hello));
      await settle(r);

      r.sessions.removeGrant(dev.device.thumbprint);
      await settle(r);
      expect(r.closes).toContainEqual({ sid: SID, reason: "grant_removed" });
      expect(r.closes).toContainEqual({ sid: SID2, reason: "grant_removed" });
      expect(r.sessions.active()).toBeNull();
      expect(r.state.promptVisible).toBe(false);
    }
  });

  it("rechecks Linux front-screen admissibility after helper teardown during takeover promotion", async () => {
    let front: "desktop" | "lock" | "login" | "other" | "none" = "desktop";
    const r = rig({
      control: true,
      system: {
        platform: "linux",
        features: [],
        front: () => front,
        noDisplay: () => false,
        openedRemotely: () => false,
        bannerWaitMs: () => 2_000,
      },
    });
    const makeLinuxDevice = async (label: string) => {
      const d = await makeDevice(label);
      return {
        ...d,
        device: {
          ...d.device,
          shortId: deviceShortIdOfThumbprint(d.device.thumbprint) ?? d.device.shortId,
        },
      };
    };
    const inc = await makeLinuxDevice("M4");
    const chal = await makeLinuxDevice("M5");
    grantControl(r, inc);
    grantControl(r, chal);

    const s1 = (await connect(r, inc, { sid: SID }))!;
    await s1.tell(SCREEN_SHARE_RECORD.controlRequest, {});
    const offer = (await connect(r, chal, { sid: SID2 }))!;
    const token = requireTakeOver(offer.states[0]);

    const exitGate = deferred();
    r.control.heldExit = exitGate.promise;
    const stopped = nextStop(r);
    const takeoverPromise = connect(r, chal, { sid: SID3, takeOver: token });
    await stopped;

    // Front switches to another user's session while incumbent helper is still exiting.
    front = "other";
    exitGate.resolve();

    const s2 = (await takeoverPromise)!;
    expect(s2.states.at(-1)).toEqual({
      phase: "ended",
      reason: "busy",
      block: "other_session",
    });
    expect(r.sessions.active()).toBeNull();
  });
});
