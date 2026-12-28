import {
  SCREEN_SHARE_RECORD,
  SCREEN_SHARE_SILENCE_MS,
  SCREEN_SHARE_TAKEOVER_TTL_MS,
} from "@specweave-studio/contracts";
import { deviceShortIdOfThumbprint } from "@specweave-studio/shared/deviceShortId";
import { describe, expect, it } from "vite-plus/test";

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

async function waitUntil(pred: () => boolean) {
  for (let i = 0; i < 200; i += 1) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error("timed out waiting for condition");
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
    const tokenA = offer.states[0]?.phase === "ended" ? offer.states[0].takeOver : undefined;
    expect(tokenA).toBeDefined();

    // 2. Wrong device (chalB) cannot use chalA's token
    const crossDevice = (await connect(r, chalB, { sid: SID3, takeOver: tokenA }))!;
    expect(crossDevice.states[0]?.phase).toBe("ended");
    expect(s1.states.at(-1)?.phase).toBe("live");

    // 3. Expired token is rejected after TTL (fresh token offered instead)
    await r.advance(SCREEN_SHARE_TAKEOVER_TTL_MS + 1);
    // Keep incumbent alive before expiry test
    await s1.tell(SCREEN_SHARE_RECORD.frameReceived, { seq: 0 });
    const expired = (await connect(r, chalA, { sid: SID2, takeOver: tokenA }))!;
    expect(expired.states[0]?.phase).toBe("ended");
    const freshToken =
      expired.states[0]?.phase === "ended" ? expired.states[0].takeOver : undefined;
    expect(freshToken).toBeDefined();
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
    expect(taken.states.at(-1)?.phase).toBe("live");

    // 6. Wrong incumbent: token issued against `taken` becomes invalid once `taken` ends and `inc2` connects
    const offerForB = (await connect(r, chalB, { sid: SID2 }))!;
    const tokenForTaken =
      offerForB.states[0]?.phase === "ended" ? offerForB.states[0].takeOver : undefined;
    expect(tokenForTaken).toBeDefined();

    r.sessions.closed(taken.sid);
    await settle(r);
    const s2 = (await connect(r, inc2, { sid: SID }))!;
    expect(s2.states.at(-1)?.phase).toBe("live");

    const staleIncumbent = (await connect(r, chalB, { sid: SID3, takeOver: tokenForTaken }))!;
    expect(staleIncumbent.states[0]?.phase).toBe("ended");
    expect(s2.states.at(-1)?.phase).toBe("live");

    // 7. Revoking challenger's grant invalidates its issued token and demotes it to tier 0
    const offerBeforeRevoke = (await connect(r, chalB, { sid: SID2 }))!;
    const revokedToken =
      offerBeforeRevoke.states[0]?.phase === "ended"
        ? offerBeforeRevoke.states[0].takeOver
        : undefined;
    expect(revokedToken).toBeDefined();
    r.sessions.removeGrant(chalB.device.thumbprint);
    const afterRevoke = (await connect(r, chalB, { sid: SID3, takeOver: revokedToken }))!;
    expect(afterRevoke.states).toEqual([{ phase: "ended", reason: "busy", busy: "viewing" }]);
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
    const token = offer.states[0]?.phase === "ended" ? offer.states[0].takeOver : undefined;
    expect(token).toBeDefined();

    // Hold helper exit while takeover runs
    const exitGate = deferred();
    r.control.heldExit = exitGate.promise;

    // Start takeover and wait until incumbent helper stop is called and suspended on exitGate
    const takeoverPromise = connect(r, chal, { sid: SID3, takeOver: token });
    await waitUntil(() => r.control.stops === 1);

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
    const token = offer.states[0]?.phase === "ended" ? offer.states[0].takeOver : undefined;
    expect(token).toBeDefined();

    const exitGate = deferred();
    r.control.heldExit = exitGate.promise;

    const takeoverPromise = connect(r, chal, { sid: SID3, takeOver: token });
    await waitUntil(() => r.control.stops === 1);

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
      const token = offer.states[0]?.phase === "ended" ? offer.states[0].takeOver : undefined;

      const exitGate = deferred();
      r.control.heldExit = exitGate.promise;
      const takeoverPromise = connect(r, chal, { sid: SID3, takeOver: token });
      await waitUntil(() => r.control.stops === 1);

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
          bannerWaitMs: () => 2_000,
        },
      });
      const makeLinuxDevice = async (label: string) => {
        const d = await makeDevice(label);
        return {
          ...d,
          device: {
            ...d.device,
            shortId: deviceShortIdOfThumbprint(d.device.thumbprint),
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
});
