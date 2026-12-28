import {
  SCREEN_SHARE_ASK_HELD_MAX,
  SCREEN_SHARE_ASK_HELD_MS,
  SCREEN_SHARE_ASK_SETUP_ACK_MS,
  SCREEN_SHARE_ASK_SETUP_EVERY_MS,
  ScreenShareAskSetupResult,
  type ScreenShareViewerDevice,
} from "@specweave-studio/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ScreenShareRelay, type ScreenSharePeer } from "./ScreenShareRelay.ts";

const DEVICE: ScreenShareViewerDevice = {
  thumbprint: "thumb",
  label: "Work laptop",
  shortId: "7F3A",
  kind: "connect",
};
const OTHER: ScreenShareViewerDevice = { ...DEVICE, thumbprint: "thumb-2", label: "Phone" };

function peer() {
  const texts: Array<string> = [];
  const end: ScreenSharePeer = {
    sendText: (text) => void texts.push(text),
    sendBinary: () => undefined,
    close: () => undefined,
    bufferedBytes: () => 0,
  };
  return { end, json: () => texts.map((text) => JSON.parse(text) as Record<string, unknown>) };
}

const status = (value: object) => JSON.stringify({ t: "status", status: value });
const missing = {
  screenRecording: true,
  control: "not_trusted",
  controlList: "device_control",
  controlWasAllowed: false,
};

/** Deadlines the relay set, run by hand: no test waits on a clock. */
function manualTimers() {
  const waiting = new Set<{ readonly ms: number; readonly run: () => void }>();
  return {
    after: (ms: number, run: () => void) => {
      const timer = { ms, run };
      waiting.add(timer);
      return () => void waiting.delete(timer);
    },
    /** Runs every waiting deadline of exactly `ms`. */
    run: (ms: number) => {
      for (const timer of waiting)
        if (timer.ms === ms) {
          waiting.delete(timer);
          timer.run();
        }
    },
  };
}

function attached() {
  let now = 1_000_000;
  const timers = manualTimers();
  let ids = 0;
  const relay = new ScreenShareRelay({
    now: () => now,
    after: timers.after,
    newSessionId: () => `ask-id-${String((ids += 1)).padStart(4, "0")}`,
  });
  const host = peer();
  const hostIn = relay.attachHost(host.end, "proof");
  return { relay, host, hostIn, timers, advance: (ms: number) => void (now += ms) };
}

describe("ScreenShareRelay readiness (1519)", () => {
  it("says the app is not running, connecting, or attached with what it reported", () => {
    const relay = new ScreenShareRelay();
    expect(relay.readiness()).toEqual({ app: "not_running", supported: false, enabled: false });
    const { relay: other, hostIn } = attached();
    expect(other.readiness()).toEqual({ app: "connecting", supported: false, enabled: false });
    hostIn.text(status({ enabled: true, supported: true, busy: false, readiness: missing }));
    expect(other.readiness()).toEqual({
      app: "attached",
      supported: true,
      enabled: true,
      readiness: missing,
    });
  });

  it("drops readiness with a wrong type or an overlong string, and keeps the status", () => {
    const { relay, hostIn } = attached();
    hostIn.text(
      status({
        enabled: true,
        supported: true,
        busy: false,
        readiness: { ...missing, control: 7 },
      }),
    );
    expect(relay.readiness()).toEqual({ app: "attached", supported: true, enabled: true });
    hostIn.text(
      status({
        enabled: true,
        supported: true,
        busy: false,
        readiness: { ...missing, controlList: "x".repeat(41) },
      }),
    );
    expect(relay.readiness()).toEqual({ app: "attached", supported: true, enabled: true });
    expect(relay.status().host).toBe(true);
  });

  it("passes a Linux machine's platform and reason on, each bounded (2018)", () => {
    const { relay, hostIn } = attached();
    const say = (readiness: object) =>
      hostIn.text(status({ enabled: true, supported: true, busy: false, readiness }));
    const linux = { ...missing, control: null, platform: "linux", reason: "no_display" };
    say(linux);
    expect(relay.readiness().readiness).toEqual(linux);
    for (const wrong of [
      { platform: "x".repeat(17) },
      { platform: 7 },
      { reason: "x".repeat(41) },
      { reason: null },
    ]) {
      say({ ...linux, ...wrong });
      expect(relay.readiness().readiness).toBeUndefined();
    }
  });

  it("sends one ask per device in the window, and only to an app that reports readiness", async () => {
    const { relay, host, hostIn, advance } = attached();
    // An app from before 1519 reports no readiness and would drop the ask.
    hostIn.text(status({ enabled: false, supported: true, busy: false }));
    expect(await relay.askSetup(DEVICE)).toEqual({ asked: false, reason: "old_app" });
    // An app from before 2081 never answers: the limit starts at the send, as it always did.
    hostIn.text(status({ enabled: false, supported: true, busy: false, readiness: missing }));
    expect(await relay.askSetup(DEVICE)).toEqual({ asked: true });
    expect(host.json().at(-1)).toMatchObject({ t: "setup_request", device: DEVICE });
    expect(await relay.askSetup(DEVICE)).toEqual({
      asked: false,
      reason: "too_soon",
      retryInMs: SCREEN_SHARE_ASK_SETUP_EVERY_MS,
    });
    advance(60_000);
    expect(await relay.askSetup(DEVICE)).toMatchObject({
      retryInMs: SCREEN_SHARE_ASK_SETUP_EVERY_MS - 60_000,
    });
    // Another device has its own window.
    expect(await relay.askSetup(OTHER)).toEqual({ asked: true });
    advance(SCREEN_SHARE_ASK_SETUP_EVERY_MS);
    expect(await relay.askSetup(DEVICE)).toEqual({ asked: true });
    expect(host.json().filter((message) => message.t === "setup_request")).toHaveLength(3);
    // Nothing is said about an ask nobody answered.
    expect(relay.readiness(DEVICE.thumbprint).ask).toBeUndefined();
  });

  it("does not ask a machine that has nothing left to set up", async () => {
    const { relay, host, hostIn } = attached();
    hostIn.text(
      status({
        enabled: true,
        supported: true,
        busy: false,
        readiness: { ...missing, control: null },
      }),
    );
    expect(await relay.askSetup(DEVICE)).toEqual({ asked: false, reason: "nothing_missing" });
    expect(host.json().some((message) => message.t === "setup_request")).toBe(false);
  });

  it("does not ask a machine that cannot share its screen", async () => {
    const { relay, host, hostIn } = attached();
    hostIn.text(status({ enabled: false, supported: false, busy: false, readiness: missing }));
    expect(await relay.askSetup(DEVICE)).toEqual({ asked: false, reason: "nothing_missing" });
    expect(host.json().some((message) => message.t === "setup_request")).toBe(false);
  });
});

describe("ScreenShareRelay asks an app that answers (2081)", () => {
  const answering = { enabled: false, supported: true, busy: false, readiness: missing };
  const ack = (id: unknown, state: string) => JSON.stringify({ t: "setup_ack", id, state });
  const lastAsk = (host: ReturnType<typeof peer>) =>
    host.json().findLast((message) => message.t === "setup_request")?.id as string;

  function answeringHost() {
    const made = attached();
    made.hostIn.text(status({ ...answering, answersAsks: true }));
    return made;
  }

  it("starts the limit when the app answers, and says what the app did", async () => {
    const { relay, host, hostIn, advance } = answeringHost();
    const asked = relay.askSetup(DEVICE);
    hostIn.text(ack(lastAsk(host), "queued"));
    expect(await asked).toEqual({ asked: true, delivery: "queued" });
    expect(relay.readiness(DEVICE.thumbprint).ask).toEqual({ state: "queued", at: 1_000_000 });
    // Only the asking device hears of its ask.
    expect(relay.readiness(OTHER.thumbprint).ask).toBeUndefined();
    expect(relay.readiness().ask).toBeUndefined();
    expect(await relay.askSetup(DEVICE)).toMatchObject({ reason: "too_soon" });
    advance(90_000);
    hostIn.text(ack(lastAsk(host), "shown"));
    expect(relay.readiness(DEVICE.thumbprint).ask).toEqual({
      state: "shown",
      at: 1_000_000,
      seenAt: 1_090_000,
    });
    // Shown stays shown, and the limit still counts from the first answer.
    hostIn.text(ack(lastAsk(host), "queued"));
    expect(relay.readiness(DEVICE.thumbprint).ask?.state).toBe("shown");
    expect(await relay.askSetup(DEVICE)).toMatchObject({
      retryInMs: SCREEN_SHARE_ASK_SETUP_EVERY_MS - 90_000,
    });
  });

  it("lets an unanswered ask be sent again at once, and counts a late answer", async () => {
    const { relay, host, hostIn, timers } = answeringHost();
    const first = relay.askSetup(DEVICE);
    timers.run(SCREEN_SHARE_ASK_SETUP_ACK_MS);
    expect(await first).toEqual({ asked: false, reason: "not_running", delivery: "no_answer" });
    const lost = lastAsk(host);
    const second = relay.askSetup(DEVICE);
    expect(lastAsk(host)).not.toBe(lost);
    // The first ask was replaced: its late answer says nothing about the second.
    hostIn.text(ack(lost, "queued"));
    timers.run(SCREEN_SHARE_ASK_SETUP_ACK_MS);
    expect(await second).toMatchObject({ delivery: "no_answer" });
    // The second one's own late answer starts the limit.
    hostIn.text(ack(lastAsk(host), "queued"));
    expect(relay.readiness(DEVICE.thumbprint).ask?.state).toBe("queued");
    expect(await relay.askSetup(DEVICE)).toMatchObject({ reason: "too_soon" });
  });

  it("takes an answer only for an ask it sent, from the app that is attached", async () => {
    const { relay, host, hostIn } = answeringHost();
    const asked = relay.askSetup(DEVICE);
    for (const wrong of [
      ack("not-the-id-it-sent", "queued"),
      ack(7, "queued"),
      ack("../../etc", "queued"),
      ack(lastAsk(host), "granted"),
      ack(lastAsk(host), undefined as unknown as string),
    ])
      hostIn.text(wrong);
    expect(relay.readiness(DEVICE.thumbprint).ask).toBeUndefined();
    // The app is replaced while the server waits: the ask did not arrive, and no limit starts.
    const next = peer();
    const nextIn = relay.attachHost(next.end, "proof");
    expect(await asked).toEqual({ asked: false, reason: "not_running" });
    hostIn.text(ack(lastAsk(host), "queued"));
    expect(relay.readiness(DEVICE.thumbprint).ask).toBeUndefined();
    nextIn.text(status({ ...answering, answersAsks: true }));
    const again = relay.askSetup(DEVICE);
    nextIn.text(ack(lastAsk(next), "shown"));
    expect(await again).toEqual({ asked: true, delivery: "shown" });
  });

  it("says a screen service cannot remind, and starts no limit", async () => {
    const { relay, host, hostIn } = answeringHost();
    const asked = relay.askSetup(DEVICE);
    hostIn.text(ack(lastAsk(host), "cannot"));
    expect(await asked).toEqual({ asked: false, reason: "not_running", delivery: "cannot" });
    expect(relay.readiness(DEVICE.thumbprint).ask).toBeUndefined();
    const again = relay.askSetup(DEVICE);
    hostIn.text(ack(lastAsk(host), "cannot"));
    expect(await again).toMatchObject({ delivery: "cannot" });
  });

  it("keeps an ask for an app that is not open and sends it when the app opens", async () => {
    let now = 5_000;
    const relay = new ScreenShareRelay({ now: () => now });
    expect(await relay.askSetup(DEVICE)).toEqual({
      asked: false,
      reason: "not_running",
      delivery: "held",
    });
    // Asking again keeps the one ask, and its first time.
    now += 1_000;
    expect(await relay.askSetup(DEVICE)).toMatchObject({ delivery: "held" });
    expect(relay.readiness(DEVICE.thumbprint)).toEqual({
      app: "not_running",
      supported: false,
      enabled: false,
      ask: { state: "held", at: 5_000 },
    });
    expect(relay.readiness(OTHER.thumbprint).ask).toBeUndefined();
    const host = peer();
    const hostIn = relay.attachHost(host.end, "proof");
    expect(host.json().some((message) => message.t === "setup_request")).toBe(false);
    hostIn.text(status({ ...answering, answersAsks: true }));
    expect(host.json().at(-1)).toMatchObject({ t: "setup_request", device: DEVICE });
    hostIn.text(ack(lastAsk(host), "queued"));
    expect(relay.readiness(DEVICE.thumbprint).ask).toEqual({ state: "queued", at: 6_000 });
    // Sent once: the next status sends nothing more.
    hostIn.text(status({ ...answering, answersAsks: true }));
    expect(host.json().filter((message) => message.t === "setup_request")).toHaveLength(1);
  });

  it("keeps a bounded number of asks, drops an old one, and sends none to a machine that is set up", async () => {
    let now = 0;
    const relay = new ScreenShareRelay({ now: () => now });
    for (let index = 0; index < SCREEN_SHARE_ASK_HELD_MAX; index += 1)
      await relay.askSetup({ ...DEVICE, thumbprint: `held-${index}` });
    expect(await relay.askSetup(DEVICE)).toEqual({ asked: false, reason: "not_running" });
    now += SCREEN_SHARE_ASK_HELD_MS;
    expect(await relay.askSetup(DEVICE)).toMatchObject({ delivery: "held" });
    expect(relay.readiness("held-0").ask).toBeUndefined();
    const host = peer();
    const hostIn = relay.attachHost(host.end, "proof");
    hostIn.text(
      status({
        enabled: true,
        supported: true,
        busy: false,
        answersAsks: true,
        readiness: { ...missing, control: null },
      }),
    );
    expect(host.json().some((message) => message.t === "setup_request")).toBe(false);
  });

  it("joins a second press to the ask that is still waiting", async () => {
    const { relay, host, hostIn } = answeringHost();
    const first = relay.askSetup(DEVICE);
    const second = relay.askSetup(DEVICE);
    expect(host.json().filter((message) => message.t === "setup_request")).toHaveLength(1);
    hostIn.text(ack(lastAsk(host), "queued"));
    expect(await first).toEqual({ asked: true, delivery: "queued" });
    expect(await second).toEqual({ asked: true, delivery: "queued" });
    expect(await relay.askSetup(DEVICE)).toMatchObject({ reason: "too_soon" });
  });

  it("keeps the limit while the app is closed, and holds nothing then", async () => {
    const { relay, host, hostIn } = answeringHost();
    const asked = relay.askSetup(DEVICE);
    hostIn.text(ack(lastAsk(host), "shown"));
    await asked;
    hostIn.closed();
    expect(await relay.askSetup(DEVICE)).toMatchObject({ asked: false, reason: "too_soon" });
    expect(relay.readiness(DEVICE.thumbprint).ask?.state).toBe("shown");
  });

  it("drops an ask kept for an app that opens with nothing missing, or that cannot share", async () => {
    const ready = { ...answering, enabled: true, readiness: { ...missing, control: null } };
    for (const opened of [ready, { ...answering, supported: false }]) {
      const relay = new ScreenShareRelay({ now: () => 1 });
      await relay.askSetup(DEVICE);
      const host = peer();
      const hostIn = relay.attachHost(host.end, "proof");
      hostIn.text(status({ ...opened, answersAsks: true }));
      expect(relay.readiness(DEVICE.thumbprint).ask).toBeUndefined();
      // Sharing going off later sends nothing for the ask that was dropped.
      hostIn.text(status({ ...answering, answersAsks: true }));
      expect(host.json().some((message) => message.t === "setup_request")).toBe(false);
    }
  });

  it("forgets an answered ask once nothing is missing", async () => {
    const { relay, host, hostIn } = answeringHost();
    const asked = relay.askSetup(DEVICE);
    hostIn.text(ack(lastAsk(host), "shown"));
    await asked;
    hostIn.text(
      status({
        enabled: true,
        supported: true,
        busy: false,
        answersAsks: true,
        readiness: { ...missing, control: null },
      }),
    );
    expect(relay.readiness(DEVICE.thumbprint).ask).toBeUndefined();
  });
});

describe("a viewer from before 2081 still reads every answer", () => {
  // The two schemas as they shipped before 2081, copied so this build cannot change them.
  const OldAsk = Schema.Union([
    Schema.Struct({ asked: Schema.Literal(true) }),
    Schema.Struct({
      asked: Schema.Literal(false),
      reason: Schema.Literals(["too_soon", "not_running", "old_app", "nothing_missing"]),
    }),
  ]);
  const OldReadiness = Schema.Struct({
    app: Schema.Literals(["attached", "connecting", "not_running"]),
    supported: Schema.Boolean,
    enabled: Schema.Boolean,
  });

  it("decodes each new answer, and a new viewer decodes each old one", () => {
    const answers: ReadonlyArray<ScreenShareAskSetupResult> = [
      { asked: true },
      { asked: true, delivery: "queued" },
      { asked: true, delivery: "shown" },
      { asked: false, reason: "not_running", delivery: "held" },
      { asked: false, reason: "not_running", delivery: "cannot" },
      { asked: false, reason: "not_running", delivery: "no_answer" },
      { asked: false, reason: "too_soon", retryInMs: 1 },
    ];
    const old = Schema.decodeUnknownOption(OldAsk);
    for (const answer of answers)
      expect(old(JSON.parse(JSON.stringify(answer)))._tag, JSON.stringify(answer)).toBe("Some");
    const current = Schema.decodeUnknownOption(ScreenShareAskSetupResult);
    expect(current({ asked: true })._tag).toBe("Some");
    expect(current({ asked: false, reason: "too_soon" })._tag).toBe("Some");
    const readiness = Schema.decodeUnknownOption(OldReadiness);
    expect(
      readiness({
        app: "attached",
        supported: true,
        enabled: false,
        ask: { state: "shown", at: 1, seenAt: 2 },
      })._tag,
    ).toBe("Some");
  });
});
