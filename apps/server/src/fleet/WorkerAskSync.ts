import { AuthAccessWriteScope } from "@specweave-studio/contracts";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { type FleetFetch, readBoundedJson } from "../studioFleet.ts";
import * as FleetTargets from "./FleetTargets.ts";
import { type FleetLink, fleetRequest, toFleetLink } from "./fleetTransport.ts";
import { type NicknamePeer, peersFrom } from "./MachineNicknameSync.ts";
import { collectAskFor, isAskId, readWorkerAsks, receiveAsk } from "./workerAsks.ts";

/** A machine reads here whether this one asks to start work on it. */
export const WORKER_ASKS_PATH = "/api/studio/worker-asks";
const MAX_BODY_BYTES = 4_096;
const READ_INTERVAL = Duration.minutes(1);

/**
 * Reads one peer's ask with the management key held there. Undefined when it is
 * offline, refuses or is too old, so what was read before stands until it ends.
 */
export async function readPeerAsk(
  fetcher: FleetLink | FleetFetch,
  peer: NicknamePeer,
  declined: string | null,
): Promise<string | null | undefined> {
  try {
    const { response } = await fleetRequest(fetcher, peer, WORKER_ASKS_PATH, {
      method: "POST",
      token: peer.managementToken,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ declined }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const body = (await readBoundedJson(response, MAX_BODY_BYTES)) as { ask?: unknown } | null;
    return isAskId(body?.ask) ? body.ask : null;
  } catch {
    return undefined;
  }
}

/** One round: each ask is kept under the peer's pinned id, never one the answer names. */
export async function syncWorkerAsks(input: {
  readonly baseDir: string;
  readonly fetcher: FleetLink | FleetFetch;
  readonly peers: ReadonlyArray<NicknamePeer>;
}): Promise<void> {
  const link = toFleetLink(input.fetcher);
  const { silenced, received } = await readWorkerAsks(input.baseDir);
  await Promise.all(
    input.peers.map(async (peer) => {
      // An ask made in the quiet hour is turned down too, so that machine can say so.
      const quiet = silenced.some((entry) => entry.environmentId === peer.environmentId);
      const last = received.find((entry) => entry.environmentId === peer.environmentId);
      // Dated from before the read: one allowed while the answer travels is already answered.
      const readAt = DateTime.toEpochMillis(DateTime.nowUnsafe());
      const ask = await readPeerAsk(link, peer, quiet ? (last?.id ?? null) : null);
      if (ask !== undefined)
        await receiveAsk(input.baseDir, {
          environmentId: peer.environmentId,
          id: ask,
          receivedAt: readAt,
        });
    }),
  );
}

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: { "cache-control": "no-store" } });

/**
 * The asking half. Only a machine with a management key here may read, and it
 * gets the ask addressed to it: who it is comes from its session, not the body.
 */
export const routeLayer = HttpRouter.add(
  "POST",
  WORKER_ASKS_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const config = yield* ServerConfig.ServerConfig;
    const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
    if (Option.isNone(session)) return refusal(401, "unauthorized");
    const { principal, scopes } = session.value;
    if (principal?.kind !== "coordinator" || !scopes.includes(AuthAccessWriteScope))
      return refusal(403, "forbidden");
    const body = yield* request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
      Effect.option,
    );
    if (Option.isNone(body)) return refusal(400, "invalid_request");
    const declined = (body.value as { declined?: unknown } | null)?.declined;
    const ask = yield* Effect.tryPromise(() =>
      collectAskFor(config.baseDir, {
        reader: principal.environmentId,
        declined: isAskId(declined) ? declined : null,
      }),
    ).pipe(Effect.option);
    if (Option.isNone(ask)) return refusal(500, "internal_error");
    return HttpServerResponse.jsonUnsafe(
      { ask: ask.value },
      { headers: { "cache-control": "no-store" } },
    );
  }),
);

/** The asked half: reads every machine this one holds a key to, once a minute. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const targets = yield* FleetTargets.FleetTargets;
    yield* targets.load.pipe(
      Effect.flatMap((fleet) =>
        Effect.tryPromise(() =>
          syncWorkerAsks({
            baseDir: config.baseDir,
            fetcher: FleetTargets.linkOf(targets),
            peers: peersFrom(fleet?.machines),
          }),
        ),
      ),
      Effect.catchCause(() => Effect.logDebug("Could not read what other machines ask.")),
      Effect.repeat(Schedule.spaced(READ_INTERVAL)),
      Effect.forkScoped,
    );
  }),
);
