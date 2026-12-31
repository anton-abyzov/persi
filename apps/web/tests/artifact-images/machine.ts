// Stands in for connection/runtime: one connected machine that answers from the scenario.
// The asset cache, its retries and the hooks above it are the app's own.
import {
  AssetWorkspaceAssetInspectionError,
  type AssetCreateUrlInput,
  WS_METHODS,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient } from "effect/http";
import { Atom } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../../../../packages/client-runtime/src/connection/model.ts";
import * as EnvironmentRegistry from "../../../../packages/client-runtime/src/connection/registry.ts";
import * as EnvironmentSupervisor from "../../../../packages/client-runtime/src/connection/supervisor.ts";
import type { RpcSession } from "../../../../packages/client-runtime/src/rpc/session.ts";
import { environmentId, NAMES } from "./files";

declare global {
  interface Window {
    /** URL requests the machine got, by "<variant>:<file name>". */
    fixtureRequests: Record<string, number>;
  }
}
window.fixtureRequests = {};

/** How many first requests per file are refused as busy, or served a dead URL. */
const SCENARIOS: Record<string, { busy: number; dead: number }> = {
  ok: { busy: 0, dead: 0 },
  // One refusal: the request's own retry recovers.
  "busy-then-ok": { busy: 1, dead: 0 },
  // The request and its three retries are refused: only asking again recovers.
  "busy-long-then-ok": { busy: 4, dead: 0 },
  "bytes-fail-then-ok": { busy: 0, dead: 1 },
  "always-busy": { busy: Infinity, dead: 0 },
};
const scenario = SCENARIOS[new URLSearchParams(location.search).get("scenario") ?? "ok"]!;

const createUrl = Effect.fn("fixture.createUrl")(function* (input: AssetCreateUrlInput) {
  const { resource } = input;
  if (resource._tag !== "media-file") return yield* Effect.never;
  const name = resource.path.slice(resource.path.lastIndexOf("/") + 1);
  const variant = input.variant ?? "full";
  const key = `${variant}:${name}`;
  const attempt = (window.fixtureRequests[key] ?? 0) + 1;
  window.fixtureRequests[key] = attempt;
  yield* Effect.sleep("300 millis");
  if (attempt <= scenario.busy) {
    return yield* new AssetWorkspaceAssetInspectionError({ resource, cause: new Error("busy") });
  }
  const folder = attempt <= scenario.busy + scenario.dead ? "gone" : "files";
  return {
    relativeUrl: `/api/assets/${folder}/${variant}/${attempt}/${name}`,
    expiresAt: Date.now() + 3_600_000,
  };
});

const listFolder = () =>
  Effect.succeed({
    entries: NAMES.map((path) => ({ path, kind: "file" as const })),
    truncated: false,
  });

// Any other call gets no answer, as from a machine that is slow to reply.
const client = new Proxy({} as Record<string, unknown>, {
  get: (_, method) => {
    if (method === WS_METHODS.assetsCreateUrl) return createUrl;
    if (method === WS_METHODS.projectsListEntries) return listFolder;
    return /subscribe|watch|attach|observe/i.test(String(method))
      ? () => Stream.never
      : () => Effect.never;
  },
});
const session = {
  client,
  initialConfig: Effect.never,
  subscribeServerConfig: () => Stream.never,
  ready: Effect.void,
  probe: Effect.void,
  closed: Effect.never,
} as unknown as RpcSession;

const target = new PrimaryConnectionTarget({
  environmentId,
  label: "studio-host",
  httpBaseUrl: location.origin,
  wsBaseUrl: location.origin.replace("http", "ws"),
});

const layerMachine = Layer.effect(
  EnvironmentRegistry.EnvironmentRegistry,
  Effect.gen(function* () {
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target,
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
      }),
      session: yield* SubscriptionRef.make(Option.some(session)),
      prepared: yield* SubscriptionRef.make(
        Option.some<PreparedConnection>({
          environmentId,
          label: target.label,
          httpBaseUrl: target.httpBaseUrl,
          socketUrl: target.wsBaseUrl,
          httpAuthorization: null,
          target,
        }),
      ),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    const withMachine = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    return {
      entries: yield* SubscriptionRef.make(
        new Map([[environmentId, { target, profile: Option.none(), enabled: true }]]),
      ),
      networkStatus: yield* SubscriptionRef.make("online" as const),
      run: (_id: unknown, effect: Effect.Effect<unknown, unknown, never>) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      runStream: (_id: unknown, stream: Stream.Stream<unknown>) => withMachine(stream),
      followStream: (_id: unknown, stream: Stream.Stream<unknown>) => withMachine(stream),
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
  }),
);

export const connectionAtomRuntime = Atom.runtime(
  Layer.mergeAll(layerMachine, FetchHttpClient.layer),
);
