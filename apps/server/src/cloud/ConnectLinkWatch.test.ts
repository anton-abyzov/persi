import { EnvironmentId } from "@specweave-studio/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  EMPTY_VOICE_SPEND,
  encodeVoiceSpend,
  nodeVoiceSpendFile,
  voiceSpendPath,
} from "../voice/live/VoiceSpend.ts";
import * as CloudLink from "./CloudLink.ts";
import {
  CLOUD_HARDWARE_IDENTITY_RECORDED,
  CLOUD_LINKED_ENVIRONMENT_ID,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import * as ConnectLinkWatch from "./ConnectLinkWatch.ts";
import * as ConnectPhoneRevocation from "./ConnectPhoneRevocation.ts";
import * as MachineHardwareIdentity from "./MachineHardwareIdentity.ts";
import { RelayRequestError } from "./relayResponse.ts";

const environmentId = EnvironmentId.make("env-watch-test");
const relayUrl = "https://relay.spec-weave.com";

const refusal = (extra: Record<string, unknown> = {}) =>
  Response.json(
    {
      _tag: "RelayAuthInvalidError",
      code: "auth_invalid",
      reason: "not_authorized",
      traceId: "trace-1",
      ...extra,
    },
    { status: 401 },
  );

const makeHarness = (input: {
  readonly linked?: boolean;
  readonly respond: (request: HttpClientRequest.HttpClientRequest) => Response | "hang";
  /** What the link service answers; false is a link made since the refused request. */
  readonly forgets?: boolean;
  /** This machine's hardware identity hash; none by default. */
  readonly hardwareIdentity?: string | null;
}) => {
  const values = new Map<string, Uint8Array>(
    input.linked === false
      ? []
      : [
          [RELAY_URL_SECRET, new TextEncoder().encode(relayUrl)],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("environment-credential")],
          [CLOUD_LINKED_USER_ID, new TextEncoder().encode("user-123")],
        ],
  );
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const forgotten: Array<string> = [];
  const ended: Array<ReadonlyArray<string>> = [];
  /** When each removed-key check was sent, on the test clock. */
  const checkedAt: Array<number> = [];
  /** Told of each removed-key check; lets a test wait for one behind real file reads. */
  const onCheck: { current: (at: number) => Effect.Effect<void> } = {
    current: () => Effect.void,
  };
  const services = Layer.mergeAll(
    MachineHardwareIdentity.layerTest(input.hardwareIdentity ?? null),
    Layer.mock(ServerSecretStore.ServerSecretStore)({
      get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
      set: (name, value) => Effect.sync(() => void values.set(name, value)),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(environmentId),
    }),
    Layer.mock(CloudLink.CloudLink)({
      unlinkRevokedElsewhere: (credential) =>
        Effect.sync(() => {
          forgotten.push(credential);
          if (input.forgets === false) return false;
          values.clear();
          return true;
        }),
    }),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      revokeSessionsByProofKeyThumbprints: (proofKeyThumbprints) =>
        Effect.sync(() => {
          ended.push(proofKeyThumbprints);
          return proofKeyThumbprints.length;
        }),
    }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.gen(function* () {
          requests.push(request);
          if (request.url.endsWith("/client-keys/removed")) {
            const at = yield* Clock.currentTimeMillis;
            checkedAt.push(at);
            yield* onCheck.current(at);
          }
          const response = input.respond(request);
          return response === "hang"
            ? yield* Effect.never
            : HttpClientResponse.fromWeb(request, response);
        }),
      ),
    ),
  );
  // The real check, so the watch and the phone revocation share one request.
  const layer = ConnectPhoneRevocation.layer.pipe(Layer.provideMerge(services));
  return { layer, requests, forgotten, ended, values, checkedAt, onCheck };
};

/** Time between successive checks, in milliseconds. */
const gaps = (times: ReadonlyArray<number>) => times.slice(1).map((time, i) => time - times[i]!);

const removedKeyChecks = (requests: ReadonlyArray<HttpClientRequest.HttpClientRequest>) =>
  requests.filter((request) => request.url.endsWith("/client-keys/removed")).length;

/** A Connect session store that lists `subjects` as its active sessions. */
const sessionsListing = (subjects: () => ReadonlyArray<string>) =>
  Layer.mock(SessionStore.SessionStore)({
    cookieName: "session",
    legacyCookieName: undefined,
    findLegacyCookie: () => undefined,
    listActive: () => Effect.sync(() => subjects().map((subject) => ({ subject }) as never)),
  });

/** The test clock, read `offset.millis` behind; sleeps still run on the test clock. */
const clockSetBack = (clock: Clock.Clock, offset: { millis: number }): Clock.Clock => {
  const millis = () => clock.currentTimeMillisUnsafe() - offset.millis;
  const nanos = () => BigInt(millis()) * 1_000_000n;
  return {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: (duration) => clock.sleep(duration),
  };
};

/** The watch with a mode the test changes; no file or database is read. */
const watchWithMode = () => {
  const mode = { lockedPhoneVoice: false, liveConnectSession: false };
  const layer = ConnectLinkWatch.layerWatchReading(Effect.sync(() => ({ ...mode })));
  return { mode, layer };
};

describe("ConnectLinkWatch", () => {
  it.effect("forgets the link when the relay says the owner deregistered this machine", () => {
    const harness = makeHarness({ respond: () => refusal({ environmentLink: "revoked" }) });
    return Effect.gen(function* () {
      expect(yield* ConnectLinkWatch.checkLinkOnce).toBe("revoked");
      expect(harness.forgotten).toEqual(["environment-credential"]);
      expect(harness.requests.map((request) => [request.method, request.url])).toEqual([
        ["GET", `${relayUrl}/v1/environments/${environmentId}/client-keys/removed`],
      ]);
      expect(harness.requests[0]?.headers.authorization).toBe("Bearer environment-credential");
      // Unlinked now: nothing more is asked.
      expect(yield* ConnectLinkWatch.checkLinkOnce).toBe("not_linked");
      expect(harness.requests).toHaveLength(1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each([
    ["a plain refusal, as an older relay sends", () => refusal()],
    ["a failure on the relay's side", () => new Response("down", { status: 503 })],
    ["an answer that is not the relay's", () => new Response("<html>", { status: 401 })],
  ] as const)("keeps the link on %s", ([, respond]) => {
    const harness = makeHarness({ respond });
    return Effect.gen(function* () {
      expect(yield* ConnectLinkWatch.checkLinkOnce).toBe("unknown");
      expect(harness.forgotten).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps the link when the relay does not answer in time", () => {
    const harness = makeHarness({ respond: () => "hang" });
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(ConnectLinkWatch.checkLinkOnce);
      yield* TestClock.adjust("11 seconds");
      expect(yield* Fiber.join(fiber)).toBe("unknown");
      expect(harness.forgotten).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "reports linked while the relay accepts the credential, and asks nothing unlinked",
    () => {
      const linked = makeHarness({ respond: () => Response.json({ proofKeyThumbprints: [] }) });
      const unlinked = makeHarness({ linked: false, respond: () => refusal() });
      return Effect.gen(function* () {
        expect(yield* ConnectLinkWatch.checkLinkOnce.pipe(Effect.provide(linked.layer))).toBe(
          "linked",
        );
        expect(yield* ConnectLinkWatch.checkLinkOnce.pipe(Effect.provide(unlinked.layer))).toBe(
          "not_linked",
        );
        expect(unlinked.requests).toEqual([]);
      });
    },
  );

  it.effect("leaves a link made since the refused request alone", () => {
    const harness = makeHarness({
      respond: () => refusal({ environmentLink: "revoked" }),
      forgets: false,
    });
    return Effect.gen(function* () {
      expect(yield* ConnectLinkWatch.checkLinkOnce).toBe("unknown");
      expect(harness.forgotten).toEqual(["environment-credential"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("asks at start, then every hour while idle, and stops asking once unlinked", () => {
    let revoked = false;
    const harness = makeHarness({
      respond: () =>
        revoked
          ? refusal({ environmentLink: "revoked" })
          : Response.json({ proofKeyThumbprints: [] }),
    });
    const watch = watchWithMode();
    return Effect.gen(function* () {
      yield* Layer.build(watch.layer);
      yield* TestClock.adjust("1 second");
      expect(harness.requests).toHaveLength(1);
      yield* TestClock.adjust("3598 seconds");
      expect(harness.requests).toHaveLength(1);
      yield* TestClock.adjust("1 second");
      expect(harness.requests).toHaveLength(2);
      revoked = true;
      yield* TestClock.adjust(ConnectLinkWatch.IDLE_CHECK_INTERVAL);
      expect(harness.requests).toHaveLength(3);
      expect(harness.forgotten).toEqual(["environment-credential"]);
      yield* TestClock.adjust("3 hours");
      expect(harness.requests).toHaveLength(3);
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect("ends the sessions of phones the relay lists, with the same request", () => {
    const harness = makeHarness({
      respond: () => Response.json({ proofKeyThumbprints: ["phone-key-1"] }),
    });
    const watch = watchWithMode();
    return Effect.gen(function* () {
      yield* Layer.build(watch.layer);
      yield* TestClock.adjust("1 second");
      expect(harness.requests).toHaveLength(1);
      expect(harness.ended).toEqual([["phone-key-1"]]);
      expect(harness.forgotten).toEqual([]);
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect("asks every 10 minutes while a Connect session is live, every 2 with voice on", () => {
    const harness = makeHarness({ respond: () => Response.json({ proofKeyThumbprints: [] }) });
    const watch = watchWithMode();
    return Effect.gen(function* () {
      yield* Layer.build(watch.layer);
      yield* TestClock.adjust("1 second");
      expect(harness.requests).toHaveLength(1);
      // A session appears on an idle machine: seen within one local tick and
      // checked then, since the last answer is older than 10 minutes.
      yield* TestClock.adjust("30 minutes");
      watch.mode.liveConnectSession = true;
      yield* TestClock.adjust("2 minutes");
      expect(harness.requests).toHaveLength(2);
      // Then every 10 minutes from that answer, not 10 plus a tick.
      yield* TestClock.adjust("20 minutes");
      expect(harness.requests).toHaveLength(4);
      expect(gaps(harness.checkedAt).slice(1)).toEqual([600_000, 600_000]);
      watch.mode.lockedPhoneVoice = true;
      yield* TestClock.adjust("10 minutes");
      expect(gaps(harness.checkedAt).slice(-3)).toEqual([120_000, 120_000, 120_000]);
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect("counts any Connect session as live, and no other kind", () => {
    const harness = makeHarness({ respond: () => Response.json({ proofKeyThumbprints: [] }) });
    let subjects = ["desktop-bootstrap"];
    const sessions = sessionsListing(() => subjects);
    return Effect.gen(function* () {
      yield* Layer.build(ConnectLinkWatch.layerWatch);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust(ConnectLinkWatch.LIVE_SESSION_CHECK_INTERVAL);
      expect(harness.requests).toHaveLength(1);
      subjects = ["desktop-bootstrap", "cloud-connect"];
      yield* TestClock.adjust("2 minutes");
      expect(harness.requests).toHaveLength(2);
    }).pipe(Effect.provide(Layer.merge(harness.layer, sessions)), Effect.scoped);
  });

  it.effect("asks every 2 minutes once the voice switch in this machine's state is on", () => {
    const harness = makeHarness({ respond: () => Response.json({ proofKeyThumbprints: [] }) });
    const config = ServerConfig.layerTest(process.cwd(), {
      prefix: "studio-link-watch-voice-",
    }).pipe(Layer.provide(NodeServices.layer));
    return Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* nodeVoiceSpendFile(voiceSpendPath(stateDir)).write(
        encodeVoiceSpend({
          ...EMPTY_VOICE_SPEND,
          preferences: { ...EMPTY_VOICE_SPEND.preferences, lockedPhoneVoice: true },
        }),
      );
      const checks = yield* Queue.unbounded<number>();
      harness.onCheck.current = (at) => Queue.offer(checks, at).pipe(Effect.asVoid);
      yield* Layer.build(ConnectLinkWatch.layerWatch);
      // The switch is read from the real file before each look, so a look can
      // start or end a little after the clock moved: wait for the check itself,
      // and move the clock a second interval only if the first brought none.
      const nextCheck = Effect.raceFirst(
        Queue.take(checks),
        TestClock.adjust(ConnectLinkWatch.VOICE_CHECK_INTERVAL).pipe(
          Effect.repeat({ times: 1 }),
          Effect.andThen(Effect.never),
        ),
      );
      const first = yield* Queue.take(checks);
      const second = yield* nextCheck;
      const third = yield* nextCheck;
      // Never as far apart as the 10 minutes of a live session or the idle hour.
      for (const gap of gaps([first, second, third])) {
        expect(gap).toBeGreaterThanOrEqual(120_000);
        expect(gap).toBeLessThanOrEqual(360_000);
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          harness.layer,
          sessionsListing(() => []),
          config,
        ),
      ),
      Effect.scoped,
    );
  });

  it.effect("checks at once when the system clock is set back", () => {
    const harness = makeHarness({ respond: () => Response.json({ proofKeyThumbprints: [] }) });
    const watch = watchWithMode();
    watch.mode.lockedPhoneVoice = true;
    const offset = { millis: 0 };
    return Effect.gen(function* () {
      const clock = clockSetBack(yield* Clock.Clock, offset);
      yield* Layer.build(watch.layer).pipe(Effect.provideService(Clock.Clock, clock));
      yield* TestClock.adjust("1 second");
      expect(harness.requests).toHaveLength(1);
      yield* TestClock.adjust("1 minute");
      // The wall clock jumps back an hour; timers keep real time, as in Node.
      offset.millis = 3_600_000;
      yield* TestClock.adjust("1 minute");
      expect(harness.requests).toHaveLength(2);
      // Then every 2 minutes from that answer again.
      yield* TestClock.adjust("2 minutes");
      expect(harness.requests).toHaveLength(3);
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect(
    "checks soon after the relay refuses a tunnel recovery, not after other failures",
    () => {
      const harness = makeHarness({ respond: () => Response.json({ proofKeyThumbprints: [] }) });
      const watch = watchWithMode();
      return Effect.gen(function* () {
        const revocation = yield* ConnectPhoneRevocation.ConnectPhoneRevocation;
        const onRecoveryFailure = ConnectPhoneRevocation.requestSyncOnRefusedRecovery(revocation);
        yield* Layer.build(watch.layer);
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("20 minutes");
        expect(harness.requests).toHaveLength(1);
        for (const error of [
          new RelayRequestError({ rejection: "forbidden", description: "forbidden" }),
          new RelayRequestError({ rejection: "unavailable", description: "down" }),
          new CloudLink.CloudLinkEndpointUnavailableError({
            reason: "runtime-not-started",
            endpointRuntimeStatus: null,
          }),
        ]) {
          yield* onRecoveryFailure(error);
        }
        yield* TestClock.adjust("1 second");
        expect(harness.requests).toHaveLength(1);
        yield* onRecoveryFailure(
          new RelayRequestError({ rejection: "unauthorized", description: "refused" }),
        );
        yield* TestClock.adjust("1 second");
        expect(harness.requests).toHaveLength(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect("asks when requested, once for a burst, and never twice within 2 minutes", () => {
    const harness = makeHarness({ respond: () => Response.json({ proofKeyThumbprints: [] }) });
    const watch = watchWithMode();
    return Effect.gen(function* () {
      const revocation = yield* ConnectPhoneRevocation.ConnectPhoneRevocation;
      yield* Layer.build(watch.layer);
      yield* TestClock.adjust("1 second");
      expect(harness.requests).toHaveLength(1);
      // Inside the gap: deferred to its end, not dropped.
      yield* revocation.requestSync();
      yield* revocation.requestSync();
      yield* TestClock.adjust("118 seconds");
      expect(harness.requests).toHaveLength(1);
      yield* TestClock.adjust("1 second");
      expect(harness.requests).toHaveLength(2);
      yield* TestClock.adjust("20 minutes");
      expect(harness.requests).toHaveLength(2);
      // Well after the gap: at once.
      yield* revocation.requestSync();
      yield* TestClock.adjust("1 second");
      expect(harness.requests).toHaveLength(3);
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  const firstCheckCases: ReadonlyArray<readonly [string, () => Response | "hang", number]> = [
    ["a plain refusal", () => refusal(), 1],
    ["an answer that is not the relay's", () => new Response("<html>", { status: 401 }), 1],
    ["a failure on the relay's side", () => new Response("down", { status: 503 }), 4],
    ["no answer in time", () => "hang", 4],
  ];
  it.effect.each(firstCheckCases)(
    "retries the first check quickly only after %s",
    ([, respond, sent]) => {
      const harness = makeHarness({ respond });
      const watch = watchWithMode();
      return Effect.gen(function* () {
        yield* Layer.build(watch.layer);
        yield* TestClock.adjust("110 seconds");
        expect(harness.requests).toHaveLength(sent);
        expect(harness.forgotten).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect("waits 2, 4, 8 minutes after checks that prove nothing, up to the interval", () => {
    let refusing = true;
    const harness = makeHarness({
      respond: () => (refusing ? refusal() : Response.json({ proofKeyThumbprints: [] })),
    });
    const watch = watchWithMode();
    watch.mode.liveConnectSession = true;
    return Effect.gen(function* () {
      yield* Layer.build(watch.layer);
      yield* TestClock.adjust("1 second");
      const expected: Array<[Duration.Input, number]> = [
        ["118 seconds", 1],
        ["1 second", 2],
        ["239 seconds", 2],
        ["1 second", 3],
        ["479 seconds", 3],
        ["1 second", 4],
        // Capped at the 10-minute interval.
        ["599 seconds", 4],
        ["1 second", 5],
        ["10 minutes", 6],
      ];
      for (const [step, count] of expected) {
        yield* TestClock.adjust(step);
        expect(harness.requests).toHaveLength(count);
      }
      // A linked answer resets the wait to the interval.
      refusing = false;
      yield* TestClock.adjust("10 minutes");
      expect(harness.requests).toHaveLength(7);
      yield* TestClock.adjust("599 seconds");
      expect(harness.requests).toHaveLength(7);
      yield* TestClock.adjust("1 second");
      expect(harness.requests).toHaveLength(8);
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect("records this machine's identity on its existing link once, then only watches", () => {
    const identity = "a".repeat(64);
    const harness = makeHarness({
      hardwareIdentity: identity,
      respond: (request) =>
        request.url.endsWith("/hardware-identity")
          ? Response.json({ recorded: true })
          : Response.json({ proofKeyThumbprints: [] }),
    });
    const watch = watchWithMode();
    return Effect.gen(function* () {
      yield* Layer.build(watch.layer);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust(ConnectLinkWatch.IDLE_CHECK_INTERVAL);
      const recordRequests = harness.requests.filter((request) =>
        request.url.endsWith("/hardware-identity"),
      );
      expect(recordRequests.map((request) => [request.method, request.url])).toEqual([
        ["POST", `${relayUrl}/v1/environments/${environmentId}/hardware-identity`],
      ]);
      expect(recordRequests[0]?.headers.authorization).toBe("Bearer environment-credential");
      expect(harness.requests).toHaveLength(3);
      // Kept locally: a link made before the id was saved can restore it now.
      const linkedId = harness.values.get(CLOUD_LINKED_ENVIRONMENT_ID);
      expect(linkedId && new TextDecoder().decode(linkedId)).toBe(environmentId);
      const recorded = harness.values.get(CLOUD_HARDWARE_IDENTITY_RECORDED);
      expect(recorded && new TextDecoder().decode(recorded)).toBe(identity);
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect("does not record the identity again after a restart once the relay has it", () => {
    const identity = "d".repeat(64);
    const harness = makeHarness({
      hardwareIdentity: identity,
      respond: (request) =>
        request.url.endsWith("/hardware-identity")
          ? Response.json({ recorded: true })
          : Response.json({ proofKeyThumbprints: [] }),
    });
    harness.values.set(CLOUD_HARDWARE_IDENTITY_RECORDED, new TextEncoder().encode(identity));
    return Effect.gen(function* () {
      expect(yield* ConnectLinkWatch.recordHardwareIdentityOnce).toBe(true);
      expect(harness.requests).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("stops trying to record the identity after a few refusals, until a relink", () => {
    const harness = makeHarness({
      hardwareIdentity: "b".repeat(64),
      respond: (request) =>
        request.url.endsWith("/hardware-identity")
          ? new Response("not found", { status: 404 })
          : Response.json({ proofKeyThumbprints: [] }),
    });
    const watch = watchWithMode();
    const recordRequests = () =>
      harness.requests.filter((request) => request.url.endsWith("/hardware-identity"));
    return Effect.gen(function* () {
      yield* Layer.build(watch.layer);
      yield* TestClock.adjust("1 second");
      for (let i = 0; i < 5; i++) {
        yield* TestClock.adjust(ConnectLinkWatch.IDLE_CHECK_INTERVAL);
      }
      expect(recordRequests()).toHaveLength(3);
      const checks = removedKeyChecks(harness.requests);
      // A relink that skipped requestSync: seen at the next local tick and
      // checked at once with the new credential, and the identity tried again.
      harness.values.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("new-environment-credential"),
      );
      yield* TestClock.adjust("2 minutes");
      expect(removedKeyChecks(harness.requests)).toBe(checks + 1);
      expect(harness.requests.at(-2)?.headers.authorization).toBe(
        "Bearer new-environment-credential",
      );
      expect(recordRequests()).toHaveLength(4);
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect("sends nothing extra when the machine has no hardware identity", () => {
    const harness = makeHarness({ respond: () => Response.json({ proofKeyThumbprints: [] }) });
    return Effect.gen(function* () {
      expect(yield* ConnectLinkWatch.recordHardwareIdentityOnce).toBe(true);
      expect(harness.requests).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });
});
