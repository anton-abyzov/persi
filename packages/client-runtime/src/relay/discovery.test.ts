import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@specweave-studio/contracts";
import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentStatusResponse,
} from "@specweave-studio/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ManagedRelay from "./managedRelay.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { ConnectionBlockedError, type NetworkStatus } from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as RelayEnvironmentDiscovery from "./discovery.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";

const environments = [
  {
    environmentId: EnvironmentId.make("environment-1"),
    label: "Environment One",
    endpoint: {
      httpBaseUrl: "https://one.example.test",
      wsBaseUrl: "wss://one.example.test",
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: "2026-06-01T00:00:00.000Z",
  },
  {
    environmentId: EnvironmentId.make("environment-2"),
    label: "Environment Two",
    endpoint: {
      httpBaseUrl: "https://two.example.test",
      wsBaseUrl: "wss://two.example.test",
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: "2026-06-01T00:00:00.000Z",
  },
] satisfies ReadonlyArray<RelayClientEnvironmentRecord>;

function status(
  environment: RelayClientEnvironmentRecord,
  value: "online" | "offline",
): RelayEnvironmentStatusResponse {
  return {
    environmentId: environment.environmentId,
    endpoint: environment.endpoint,
    status: value,
    checkedAt: "2026-06-01T00:00:00.000Z",
  };
}

function onlineWithDescriptor(
  environment: RelayClientEnvironmentRecord,
  orchestrationProtocolVersion = ORCHESTRATION_PROTOCOL_VERSION,
): RelayEnvironmentStatusResponse {
  return {
    ...status(environment, "online"),
    descriptor: {
      environmentId: environment.environmentId,
      label: environment.label,
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "9.0.0",
      orchestrationProtocolVersion,
      capabilities: { repositoryIdentity: true },
    },
  };
}

/** A token whose subject names the account; discovery only decodes it. */
function unsignedToken(accountId: string): string {
  const part = (value: object) =>
    btoa(JSON.stringify(value)).replace(/=+$/u, "").replace(/\+/gu, "-").replace(/\//gu, "_");
  return `${part({ alg: "none" })}.${part({ sub: accountId })}.signature`;
}

const makeHarness = Effect.fn("RelayDiscoveryTest.makeHarness")(function* () {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
  const listCalls = yield* Ref.make(0);
  const listed = yield* Ref.make<ReadonlyArray<RelayClientEnvironmentRecord>>(environments);
  const statusCalls = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const listFailure = yield* Ref.make<ManagedRelay.ManagedRelayClientError | null>(null);
  const secondListCall = yield* Deferred.make<void>();
  const clerkToken = yield* Ref.make<string | null>("clerk-token");
  const sessionIdentity = { accountId: "account-1" };
  const wakeups = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly reason: "application-active" | "credentials-changed";
  }>({
    sequence: 0,
    reason: "application-active",
  });
  const statusRequests = yield* Ref.make(
    new Map<
      string,
      Deferred.Deferred<RelayEnvironmentStatusResponse, ManagedRelay.ManagedRelayClientError>
    >(),
  );
  for (const environment of environments) {
    const request = yield* Deferred.make<
      RelayEnvironmentStatusResponse,
      ManagedRelay.ManagedRelayClientError
    >();
    yield* Ref.update(statusRequests, (current) => {
      const next = new Map(current);
      next.set(environment.environmentId, request);
      return next;
    });
  }

  const client = ManagedRelay.ManagedRelayClient.of({
    relayUrl: "https://relay.example.test",
    getManagedTunnelPolicy: () => Effect.die("unused"),
    listEnvironments: () =>
      Effect.gen(function* () {
        const count = yield* Ref.updateAndGet(listCalls, (current) => current + 1);
        if (count >= 2) {
          yield* Deferred.succeed(secondListCall, undefined);
        }
        const failure = yield* Ref.get(listFailure);
        if (failure) {
          return yield* failure;
        }
        return yield* Ref.get(listed);
      }),
    getEnvironmentStatus: ({ environmentId }) =>
      Ref.update(statusCalls, (current) =>
        new Map(current).set(environmentId, (current.get(environmentId) ?? 0) + 1),
      ).pipe(
        Effect.andThen(Ref.get(statusRequests)),
        Effect.flatMap((requests) => Deferred.await(requests.get(environmentId)!)),
      ),
    listDevices: () => Effect.die("unused"),
    createEnvironmentLinkChallenge: () => Effect.die("unused"),
    linkEnvironment: () => Effect.die("unused"),
    unlinkEnvironment: () => Effect.die("unused"),
    deleteAccount: () => Effect.die("unused"),
    connectEnvironment: () => Effect.die("unused"),
    registerDevice: () => Effect.die("unused"),
    unregisterDevice: () => Effect.die("unused"),
    registerLiveActivity: () => Effect.die("unused"),
    listPhones: () => Effect.die("unused"),
    removePhone: () => Effect.die("unused"),
    getAgentActivitySnapshot: () => Effect.die("unused"),
    resetTokenCache: Effect.void,
  } satisfies ManagedRelay.ManagedRelayClient["Service"]);
  const connectivity = Connectivity.Connectivity.of({
    status: SubscriptionRef.get(networkStatus),
    changes: SubscriptionRef.changes(networkStatus),
  });
  const layer = RelayEnvironmentDiscovery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ManagedRelay.ManagedRelayClient, client),
        Layer.succeed(
          ClientCapabilities.CloudSession,
          ClientCapabilities.CloudSession.of({
            identity: Ref.get(clerkToken).pipe(
              Effect.map((token) =>
                token === null ? Option.none() : Option.some(sessionIdentity),
              ),
            ),
            clerkToken: Ref.get(clerkToken).pipe(
              Effect.filterOrFail(
                (token) => token !== null,
                () =>
                  new ConnectionBlockedError({
                    reason: "authentication",
                    detail: "Signed out.",
                  }),
              ),
            ),
          }),
        ),
        Layer.succeed(Connectivity.Connectivity, connectivity),
        Layer.succeed(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({
            changes: SubscriptionRef.changes(wakeups).pipe(
              Stream.drop(1),
              Stream.map((event) => event.reason),
            ),
          }),
        ),
      ),
    ),
  );

  /** Swaps in a fresh lookup for later probes of this machine and returns it. */
  const nextStatus = Effect.fn("RelayDiscoveryTest.nextStatus")(function* (
    environment: RelayClientEnvironmentRecord,
  ) {
    const request = yield* Deferred.make<
      RelayEnvironmentStatusResponse,
      ManagedRelay.ManagedRelayClientError
    >();
    yield* Ref.update(statusRequests, (current) =>
      new Map(current).set(environment.environmentId, request),
    );
    return request;
  });

  return {
    layer,
    listCalls,
    listed,
    listFailure,
    clerkToken,
    networkStatus,
    secondListCall,
    statusRequests,
    nextStatus,
    /** Every later probe of this machine answers `response` at once. */
    answer: (environment: RelayClientEnvironmentRecord, response: RelayEnvironmentStatusResponse) =>
      nextStatus(environment).pipe(
        Effect.flatMap((request) => Deferred.succeed(request, response)),
      ),
    probes: (environment: RelayClientEnvironmentRecord) =>
      Ref.get(statusCalls).pipe(Effect.map((calls) => calls.get(environment.environmentId) ?? 0)),
    wake: (reason: "application-active" | "credentials-changed") =>
      SubscriptionRef.update(wakeups, (event) => ({
        sequence: event.sequence + 1,
        reason,
      })),
  };
});

describe("RelayEnvironmentDiscovery", () => {
  it.effect("publishes each environment status as soon as that lookup completes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const refreshFiber = yield* Effect.forkChild(discovery.refresh);

        const checking = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === 2),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(
          [...checking.environments.values()].every((entry) => entry.availability === "checking"),
        ).toBe(true);

        const requests = yield* Ref.get(harness.statusRequests);
        yield* Deferred.succeed(
          requests.get(environments[1]!.environmentId)!,
          status(environments[1]!, "online"),
        );

        const partiallyResolved = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter(
            (state) =>
              state.environments.get(environments[1]!.environmentId)?.availability === "online",
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(
          partiallyResolved.environments.get(environments[0]!.environmentId)?.availability,
        ).toBe("checking");

        yield* Deferred.succeed(
          requests.get(environments[0]!.environmentId)!,
          status(environments[0]!, "offline"),
        );
        yield* Fiber.join(refreshFiber);

        const complete = yield* SubscriptionRef.get(discovery.state);
        expect(complete.environments.get(environments[0]!.environmentId)?.availability).toBe(
          "offline",
        );
        expect(complete.refreshing).toBe(false);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "preserves discovered rows while offline and refreshes after connectivity returns",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
          const requests = yield* Ref.get(harness.statusRequests);
          for (const environment of environments) {
            yield* Deferred.succeed(
              requests.get(environment.environmentId)!,
              status(environment, "online"),
            );
          }
          yield* discovery.refresh;

          const offlineFiber = yield* SubscriptionRef.changes(discovery.state).pipe(
            Stream.filter((state) => state.offline),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* SubscriptionRef.set(harness.networkStatus, "offline");
          yield* Fiber.join(offlineFiber);
          expect((yield* SubscriptionRef.get(discovery.state)).environments.size).toBe(2);

          yield* SubscriptionRef.set(harness.networkStatus, "online");
          yield* Deferred.await(harness.secondListCall);
          expect(yield* Ref.get(harness.listCalls)).toBe(2);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("publishes listing failures without rejecting the refresh command", () =>
    Effect.gen(function* () {
      const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
      const client = ManagedRelay.ManagedRelayClient.of({
        relayUrl: "https://relay.example.test",
        getManagedTunnelPolicy: () => Effect.die("unused"),
        listEnvironments: () =>
          Effect.fail(
            new ManagedRelay.ManagedRelayRequestTimeoutError({
              activity: "Relay environment listing",
              timeoutMs: ManagedRelay.MANAGED_RELAY_REQUEST_TIMEOUT_MS,
              traceId: null,
            }),
          ),
        getEnvironmentStatus: () => Effect.die("unused"),
        listDevices: () => Effect.die("unused"),
        createEnvironmentLinkChallenge: () => Effect.die("unused"),
        linkEnvironment: () => Effect.die("unused"),
        unlinkEnvironment: () => Effect.die("unused"),
        deleteAccount: () => Effect.die("unused"),
        connectEnvironment: () => Effect.die("unused"),
        registerDevice: () => Effect.die("unused"),
        unregisterDevice: () => Effect.die("unused"),
        registerLiveActivity: () => Effect.die("unused"),
        listPhones: () => Effect.die("unused"),
        removePhone: () => Effect.die("unused"),
        getAgentActivitySnapshot: () => Effect.die("unused"),
        resetTokenCache: Effect.void,
      } satisfies ManagedRelay.ManagedRelayClient["Service"]);
      const layer = RelayEnvironmentDiscovery.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ManagedRelay.ManagedRelayClient, client),
            Layer.succeed(ClientCapabilities.CloudSession, {
              identity: Effect.succeedSome({ accountId: "account-1" }),
              clerkToken: Effect.succeed("clerk-token"),
            }),
            Layer.succeed(Connectivity.Connectivity, {
              status: SubscriptionRef.get(networkStatus),
              changes: SubscriptionRef.changes(networkStatus),
            }),
            Layer.succeed(
              ConnectionWakeups.ConnectionWakeups,
              ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
            ),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* discovery.refresh;

        const state = yield* SubscriptionRef.get(discovery.state);
        expect(state.refreshing).toBe(false);
        expect(Option.getOrThrow(state.error)).toMatchObject({
          _tag: "ConnectionTransientError",
          reason: "timeout",
          message: `Relay environment listing timed out. ${NETWORK_BLOCKING_HINT}`,
        });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("clears previously discovered rows when a refresh fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const requests = yield* Ref.get(harness.statusRequests);
        for (const environment of environments) {
          yield* Deferred.succeed(
            requests.get(environment.environmentId)!,
            status(environment, "online"),
          );
        }
        yield* discovery.refresh;
        expect((yield* SubscriptionRef.get(discovery.state)).environments.size).toBe(2);

        yield* Ref.set(
          harness.listFailure,
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "list relay-managed environments",
            cause: new Error("Relay request failed."),
          }),
        );
        yield* discovery.refresh;

        const failed = yield* SubscriptionRef.get(discovery.state);
        expect(failed.environments.size).toBe(0);
        expect(Option.isSome(failed.error)).toBe(true);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("refreshes proactively when credentials change before any manual refresh", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const requests = yield* Ref.get(harness.statusRequests);
        for (const environment of environments) {
          yield* Deferred.succeed(
            requests.get(environment.environmentId)!,
            status(environment, "online"),
          );
        }

        // Let the scoped wakeup subscription start before emitting, mirroring
        // a real sign-in which always happens long after service start.
        yield* Effect.yieldNow;

        // Sign-in activates the session and emits credentials-changed; the
        // list must populate without any screen having asked for a refresh.
        yield* harness.wake("credentials-changed");
        const populated = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter(
            (state) => state.environments.size === environments.length && !state.refreshing,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(Option.isNone(populated.error)).toBe(true);
        expect(yield* Ref.get(harness.listCalls)).toBe(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("settles to a clean empty state when refreshed while signed out", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* Ref.set(harness.clerkToken, null);
        yield* discovery.refresh;

        const state = yield* SubscriptionRef.get(discovery.state);
        expect(state.environments.size).toBe(0);
        expect(state.refreshing).toBe(false);
        expect(Option.isNone(state.error)).toBe(true);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("does not republish stale rows after sign-out invalidates an in-flight refresh", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const refreshFiber = yield* Effect.forkChild(discovery.refresh);
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === environments.length),
          Stream.runHead,
        );

        yield* Ref.set(harness.clerkToken, null);
        yield* harness.wake("credentials-changed");
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === 0),
          Stream.runHead,
        );

        const requests = yield* Ref.get(harness.statusRequests);
        for (const environment of environments) {
          yield* Deferred.succeed(
            requests.get(environment.environmentId)!,
            status(environment, "online"),
          );
        }
        yield* Fiber.join(refreshFiber);
        yield* Effect.yieldNow;

        expect((yield* SubscriptionRef.get(discovery.state)).environments.size).toBe(0);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

const MINUTE = 60_000;
const one: RelayClientEnvironmentRecord = environments[0]!;
const two: RelayClientEnvironmentRecord = environments[1]!;

describe("probeDue", () => {
  const offline = (probedAt: number, offlineSince: number) => ({
    status: status(one, "offline"),
    probedAt,
    offlineSince,
  });
  const online = (response: RelayEnvironmentStatusResponse) => ({
    status: response,
    probedAt: 0,
    offlineSince: null,
  });

  it("asks an offline machine again after as long as it has been offline, from 5 to 30 minutes", () => {
    // Early timers get 30 seconds of slack.
    expect(RelayEnvironmentDiscovery.probeDue(offline(0, 0), one, 4.5 * MINUTE - 1)).toBe(false);
    expect(RelayEnvironmentDiscovery.probeDue(offline(0, 0), one, 4.5 * MINUTE)).toBe(true);
    expect(RelayEnvironmentDiscovery.probeDue(offline(10 * MINUTE, 0), one, 19 * MINUTE)).toBe(
      false,
    );
    expect(RelayEnvironmentDiscovery.probeDue(offline(10 * MINUTE, 0), one, 20 * MINUTE)).toBe(
      true,
    );
    expect(RelayEnvironmentDiscovery.probeDue(offline(40 * MINUTE, 0), one, 69 * MINUTE)).toBe(
      false,
    );
    expect(RelayEnvironmentDiscovery.probeDue(offline(40 * MINUTE, 0), one, 70 * MINUTE)).toBe(
      true,
    );
  });

  it("gives a released tunnel the same schedule as any offline machine", () => {
    // Recovery keeps the hostname, so jumping to 30 minutes would only hide an updated host.
    const released = {
      status: { ...status(one, "offline"), offlineReason: "tunnel_released" as const },
      probedAt: 0,
      offlineSince: 0,
    };
    expect(RelayEnvironmentDiscovery.probeDue(released, one, 4.5 * MINUTE - 1)).toBe(false);
    expect(RelayEnvironmentDiscovery.probeDue(released, one, 4.5 * MINUTE)).toBe(true);
  });

  it("carries a compatible online answer for 30 minutes and never any other online answer", () => {
    expect(
      RelayEnvironmentDiscovery.probeDue(online(onlineWithDescriptor(one)), one, 29 * MINUTE),
    ).toBe(false);
    expect(
      RelayEnvironmentDiscovery.probeDue(online(onlineWithDescriptor(one)), one, 29.5 * MINUTE),
    ).toBe(true);
    // Replaying an incompatible descriptor would block a host updated since.
    expect(
      RelayEnvironmentDiscovery.probeDue(
        online(onlineWithDescriptor(one, ORCHESTRATION_PROTOCOL_VERSION + 1)),
        one,
        0,
      ),
    ).toBe(true);
    expect(RelayEnvironmentDiscovery.probeDue(online(status(one, "online")), one, 0)).toBe(true);
  });

  it("asks again with no answer, a clock that moved back or a changed endpoint", () => {
    expect(RelayEnvironmentDiscovery.probeDue(undefined, one, 0)).toBe(true);
    expect(
      RelayEnvironmentDiscovery.probeDue(offline(10 * MINUTE, 10 * MINUTE), one, 9 * MINUTE),
    ).toBe(true);
    expect(
      RelayEnvironmentDiscovery.probeDue(
        offline(0, 0),
        { ...one, endpoint: { ...one.endpoint, httpBaseUrl: "https://moved.example.test" } },
        MINUTE,
      ),
    ).toBe(true);
  });
});

describe("RelayEnvironmentDiscovery.refreshDue", () => {
  it.effect("probes only machines that are due and shows the others with their last answer", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.answer(one, status(one, "offline"));
      yield* harness.answer(two, onlineWithDescriptor(two));
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* discovery.refresh;

        yield* TestClock.adjust("1 minute");
        yield* discovery.refreshDue;
        expect(yield* harness.probes(one)).toBe(1);
        expect(yield* harness.probes(two)).toBe(1);
        const remembered = yield* SubscriptionRef.get(discovery.state);
        expect(remembered.refreshing).toBe(false);
        const rememberedOne = remembered.environments.get(one.environmentId);
        expect(rememberedOne?.availability).toBe("offline");
        expect(Option.getOrNull(rememberedOne!.status)?.status).toBe("offline");
        expect(remembered.environments.get(two.environmentId)?.availability).toBe("online");

        // A forced refresh asks every machine, remembered or not.
        yield* discovery.refresh;
        expect(yield* harness.probes(one)).toBe(2);
        expect(yield* harness.probes(two)).toBe(2);

        // Five minutes on, the offline machine is due and the online one is not.
        yield* TestClock.adjust("5 minutes");
        const request = yield* harness.nextStatus(one);
        const refreshFiber = yield* Effect.forkChild(discovery.refreshDue);
        const listed = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.refreshing && state.environments.size === 2),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(listed.environments.get(one.environmentId)?.availability).toBe("checking");
        expect(listed.environments.get(two.environmentId)?.availability).toBe("online");
        yield* Deferred.succeed(request, status(one, "offline"));
        yield* Fiber.join(refreshFiber);
        expect(yield* harness.probes(one)).toBe(3);
        expect(yield* harness.probes(two)).toBe(2);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("asks an offline machine again at +5, +10, +20 and +40 minutes, then every 30", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.answer(one, status(one, "offline"));
      yield* harness.answer(two, status(two, "offline"));
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* discovery.refresh;
        const askedAt: Array<number> = [];
        // The reconciler's 5-minute timer.
        for (let minute = 5; minute <= 100; minute += 5) {
          yield* TestClock.adjust("5 minutes");
          const before = yield* harness.probes(one);
          yield* discovery.refreshDue;
          if ((yield* harness.probes(one)) > before) askedAt.push(minute);
        }
        expect(askedAt).toEqual([5, 10, 20, 40, 70, 100]);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("starts the offline schedule again after the machine answers online", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.answer(one, status(one, "offline"));
      yield* harness.answer(two, onlineWithDescriptor(two));
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* discovery.refresh;
        yield* TestClock.adjust("5 minutes");
        yield* discovery.refreshDue;
        yield* TestClock.adjust("5 minutes");
        yield* discovery.refreshDue;
        expect(yield* harness.probes(one)).toBe(3);

        yield* harness.answer(one, onlineWithDescriptor(one));
        yield* TestClock.adjust("10 minutes");
        yield* discovery.refreshDue;
        yield* harness.answer(one, status(one, "offline"));
        yield* TestClock.adjust("30 minutes");
        yield* discovery.refreshDue;
        expect(yield* harness.probes(one)).toBe(5);

        // Offline again just now, so due in 5 minutes, not 30.
        yield* TestClock.adjust("5 minutes");
        yield* discovery.refreshDue;
        expect(yield* harness.probes(one)).toBe(6);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("always asks again a machine whose descriptor is incompatible", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.answer(one, onlineWithDescriptor(one, ORCHESTRATION_PROTOCOL_VERSION + 1));
      yield* harness.answer(two, onlineWithDescriptor(two));
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* discovery.refresh;
        yield* discovery.refreshDue;
        yield* discovery.refreshDue;
        expect(yield* harness.probes(one)).toBe(3);
        expect(yield* harness.probes(two)).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("asks again after a failed probe and after an unlisted machine is listed again", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.answer(one, status(one, "offline"));
      yield* harness.answer(two, status(two, "offline"));
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* discovery.refresh;

        const failing = yield* harness.nextStatus(one);
        yield* Deferred.fail(
          failing,
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "get relay environment status",
            cause: new Error("Relay request failed."),
          }),
        );
        yield* Ref.set(harness.listed, [one]);
        yield* discovery.refresh;
        expect(yield* harness.probes(one)).toBe(2);
        expect(yield* harness.probes(two)).toBe(1);

        yield* Ref.set(harness.listed, environments);
        yield* discovery.refreshDue;
        expect(yield* harness.probes(one)).toBe(3);
        expect(yield* harness.probes(two)).toBe(2);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("forgets every answer when a refresh finds another account signed in", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.answer(one, status(one, "offline"));
      yield* harness.answer(two, status(two, "offline"));
      yield* Ref.set(harness.clerkToken, unsignedToken("account-1"));
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* discovery.refresh;

        yield* Ref.set(harness.clerkToken, unsignedToken("account-2"));
        yield* discovery.refreshDue;
        expect(yield* harness.probes(one)).toBe(2);
        expect(yield* harness.probes(two)).toBe(2);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("probes only machines that are due when connectivity returns", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.answer(one, status(one, "offline"));
      yield* harness.answer(two, status(two, "offline"));
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        // Let the connectivity subscription read the current status first.
        yield* Effect.yieldNow;
        yield* discovery.refresh;

        const offlineFiber = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.offline),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* SubscriptionRef.set(harness.networkStatus, "offline");
        yield* Fiber.join(offlineFiber);
        yield* SubscriptionRef.set(harness.networkStatus, "online");
        yield* Deferred.await(harness.secondListCall);
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => !state.refreshing),
          Stream.runHead,
        );
        expect(yield* harness.probes(one)).toBe(1);
        expect(yield* harness.probes(two)).toBe(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("forgets every answer when the account changes, even one still in flight", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.answer(one, status(one, "offline"));
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        // The second machine's answer stays on its way.
        const refreshFiber = yield* Effect.forkChild(discovery.refresh);
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter(
            (state) => state.environments.get(one.environmentId)?.availability === "offline",
          ),
          Stream.runHead,
        );

        yield* Ref.set(harness.clerkToken, null);
        yield* harness.wake("credentials-changed");
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === 0),
          Stream.runHead,
        );
        // The signed-out refresh waits for the first one to finish.
        const signedOutRefresh = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.refreshing),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        const requests = yield* Ref.get(harness.statusRequests);
        yield* Deferred.succeed(requests.get(two.environmentId)!, status(two, "offline"));
        yield* Fiber.join(refreshFiber);
        yield* Fiber.join(signedOutRefresh);
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => !state.refreshing),
          Stream.runHead,
        );

        yield* Ref.set(harness.clerkToken, "clerk-token");
        yield* discovery.refreshDue;
        expect(yield* harness.probes(one)).toBe(2);
        expect(yield* harness.probes(two)).toBe(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("asks an online machine again after a failed list stops showing it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.answer(one, onlineWithDescriptor(one));
      yield* harness.answer(two, status(two, "offline"));
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* discovery.refresh;

        yield* Ref.set(
          harness.listFailure,
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "list relay-managed environments",
            cause: new Error("Relay request failed."),
          }),
        );
        yield* discovery.refreshDue;
        yield* Ref.set(harness.listFailure, null);
        yield* discovery.refreshDue;
        // Replaying the online answer would look fresh to the compatibility
        // watch and clear a newer socket rejection.
        expect(yield* harness.probes(one)).toBe(2);
        expect(yield* harness.probes(two)).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
