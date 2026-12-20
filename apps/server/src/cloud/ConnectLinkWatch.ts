/**
 * The one look at the relay's removed-phone list, which answers two things:
 * which phones the owner removed (their sessions end here) and whether the
 * owner deregistered this machine from another device (the relay has no way
 * to tell a machine, so a linked machine asks). Only the relay's explicit
 * word that the link is gone forgets the link here; an unreachable relay, a
 * failure on its side or a plain refusal changes nothing.
 *
 * How often it asks follows what a removed phone could still use here: every
 * {@link VOICE_CHECK_INTERVAL} while locked-phone voice is on, every
 * {@link LIVE_SESSION_CHECK_INTERVAL} while a Connect session is live, every
 * {@link IDLE_CHECK_INTERVAL} otherwise. It also asks at start, on a relink,
 * when asked to (`requestSync`) and when the relay refuses a tunnel recovery.
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { HttpClient } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CONNECT_SUBJECT } from "../fleet/ConnectDeviceTrust.ts";
import { makeRelayEnvironmentHttpClient } from "../relay/relayEnvironmentClient.ts";
import { forkParked } from "../serverActivation.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectPhoneRevocation from "./ConnectPhoneRevocation.ts";
import * as MachineHardwareIdentity from "./MachineHardwareIdentity.ts";
import {
  CLOUD_HARDWARE_IDENTITY_RECORDED,
  CLOUD_LINKED_ENVIRONMENT_ID,
  CLOUD_LINKED_USER_ID,
  readRelayConnection,
  readRelayConnectionStrictly,
} from "./config.ts";
import { lockedPhoneVoiceAt } from "./voiceMint.ts";

const RELAY_REQUEST_TIMEOUT = "10 seconds";
/**
 * While locked-phone voice is on (1690): a voice login lasts 7 days, so a
 * missed removal order is caught within this.
 */
export const VOICE_CHECK_INTERVAL = "2 minutes";
/** While a Connect session is unexpired or connected and voice is off. */
export const LIVE_SESSION_CHECK_INTERVAL = "10 minutes";
/**
 * Otherwise. A removed phone holds nothing here to end, and the relay already
 * refuses its sign-ins; only noticing a deregistration waits this long.
 */
export const IDLE_CHECK_INTERVAL = "60 minutes";
/** How often the mode is read again; local reads only. */
const LOCAL_TICK = "2 minutes";
/** Checks asked for at once, for the same credential, are at least this far apart. */
const REQUESTED_CHECK_GAP = "2 minutes";
/** The wait after a check that proved nothing; it doubles up to the mode's interval. */
const FIRST_RETRY_DELAY = "2 minutes";

const millis = (duration: Duration.Input) => Duration.toMillis(duration);

export type LinkWatchResult = "not_linked" | "linked" | "revoked" | "unknown";

/**
 * One look. `revoked` means the link was forgotten here just now; `unknown`
 * covers everything that proves nothing. Never fails.
 */
export const checkLinkOnce: Effect.Effect<
  LinkWatchResult,
  never,
  CloudLink.CloudLink | ConnectPhoneRevocation.ConnectPhoneRevocation
> = Effect.gen(function* () {
  const cloudLink = yield* CloudLink.CloudLink;
  const revocation = yield* ConnectPhoneRevocation.ConnectPhoneRevocation;
  const answer = yield* revocation.checkRelay();
  if (answer._tag !== "revoked") return answer._tag;
  const forgotten = yield* cloudLink.unlinkRevokedElsewhere(answer.credential);
  return forgotten ? ("revoked" as const) : ("unknown" as const);
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logDebug("Could not ask Persi whether this machine is still linked", {
      cause,
    }).pipe(Effect.as("unknown" as const)),
  ),
);

/**
 * Brings a link made by an older version up to date, once the relay has just
 * accepted it: keeps the linked environment id locally (so a lost
 * environment-id file is restored, not replaced) and records this machine's
 * hardware identity on the relay (so a later reinstall replaces the record
 * instead of adding a second). `true` when done or nothing is left to do;
 * `false` to try again later. Never fails.
 */
export const recordHardwareIdentityOnce: Effect.Effect<
  boolean,
  never,
  | ServerSecretStore.ServerSecretStore
  | ServerEnvironment.ServerEnvironment
  | MachineHardwareIdentity.MachineHardwareIdentity
  | HttpClient.HttpClient
> = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const connection = yield* readRelayConnection;
  if (connection === null) return false;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  if (Option.isNone(yield* secrets.get(CLOUD_LINKED_ENVIRONMENT_ID))) {
    yield* secrets.set(CLOUD_LINKED_ENVIRONMENT_ID, new TextEncoder().encode(environmentId));
  }
  const identity = yield* MachineHardwareIdentity.MachineHardwareIdentity;
  const userId = yield* secrets.get(CLOUD_LINKED_USER_ID);
  if (Option.isNone(userId)) return true;
  const linkedUserId = new TextDecoder().decode(userId.value);
  const hardwareIdentity = yield* identity.forAccount(linkedUserId);
  if (hardwareIdentity === null) return true;
  const recorded = yield* secrets.get(CLOUD_HARDWARE_IDENTITY_RECORDED);
  if (Option.isSome(recorded) && new TextDecoder().decode(recorded.value) === hardwareIdentity) {
    return true;
  }
  const client = yield* makeRelayEnvironmentHttpClient(connection);
  yield* client.server
    .recordHardwareIdentity({
      params: { environmentId },
      payload: { hardwareIdentity, userId: linkedUserId },
    })
    .pipe(Effect.timeout(RELAY_REQUEST_TIMEOUT));
  yield* secrets.set(CLOUD_HARDWARE_IDENTITY_RECORDED, new TextEncoder().encode(hardwareIdentity));
  return true;
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logDebug("Could not bring this machine's Connect link up to date", { cause }).pipe(
      Effect.as(false),
    ),
  ),
);

/** Failed attempts to record the identity before waiting for the next restart or relink. */
const IDENTITY_RECORD_ATTEMPTS = 3;

/** What sets how often the watch asks; read again on every local tick. */
export interface LinkWatchMode {
  readonly lockedPhoneVoice: boolean;
  /** Any unrevoked `cloud-connect` session that is unexpired or connected. */
  readonly liveConnectSession: boolean;
}

/** How long a linked answer holds in this mode. */
export const checkIntervalMillis = (mode: LinkWatchMode): number =>
  millis(
    mode.lockedPhoneVoice
      ? VOICE_CHECK_INTERVAL
      : mode.liveConnectSession
        ? LIVE_SESSION_CHECK_INTERVAL
        : IDLE_CHECK_INTERVAL,
  );

/** The wait after `failures` checks in a row proved nothing: 2, 4, 8 minutes ..., capped. */
export const retryDelayMillis = (failures: number, intervalMillis: number): number =>
  Math.min(millis(FIRST_RETRY_DELAY) * 2 ** Math.max(0, failures - 1), intervalMillis);

/** The watch's memory for one credential; all times on the Effect clock. */
interface WatchState {
  credential: string | null;
  lastAnswerAt: number | null;
  lastLinkedAt: number | null;
  failures: number;
  /** A requested check waiting for {@link REQUESTED_CHECK_GAP} to pass. */
  requested: boolean;
}

const freshState = (credential: string | null): WatchState => ({
  credential,
  lastAnswerAt: null,
  lastLinkedAt: null,
  failures: 0,
  requested: false,
});

/** When the next check is due for this credential. */
const nextCheckAt = (state: WatchState, intervalMillis: number): number => {
  if (state.lastAnswerAt === null) return Number.NEGATIVE_INFINITY;
  const scheduled =
    state.failures > 0 || state.lastLinkedAt === null
      ? state.lastAnswerAt + retryDelayMillis(state.failures, intervalMillis)
      : state.lastLinkedAt + intervalMillis;
  const requested = state.requested
    ? state.lastAnswerAt + millis(REQUESTED_CHECK_GAP)
    : Number.POSITIVE_INFINITY;
  return Math.min(scheduled, requested);
};

/**
 * The watch with its mode read by `readMode`. One loop wakes at the local
 * tick, when the next check is due, or on `requestSync`, whichever is first.
 */
export const layerWatchReading = <R>(readMode: Effect.Effect<LinkWatchMode, never, R>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const cloudLink = yield* CloudLink.CloudLink;
      const revocation = yield* ConnectPhoneRevocation.ConnectPhoneRevocation;
      let state = freshState(null);
      // Attempts left; 0 once recorded. An older relay has no route for it, so
      // a few tries per link is enough until the relay is updated.
      const attemptsLeft = yield* Ref.make(IDENTITY_RECORD_ATTEMPTS);

      const forget = Effect.gen(function* () {
        state = freshState(null);
        // A new link carries the identity itself; look again after a relink.
        yield* Ref.set(attemptsLeft, IDENTITY_RECORD_ATTEMPTS);
      });

      const recordIdentity = Effect.gen(function* () {
        if ((yield* Ref.get(attemptsLeft)) === 0) return;
        const recorded = yield* recordHardwareIdentityOnce;
        yield* Ref.update(attemptsLeft, (left) => (recorded ? 0 : Math.max(0, left - 1)));
      });

      /** Checks when due; answers how long to wait before looking again. */
      const step = Effect.gen(function* () {
        // A store that cannot be read now fails, below, and keeps what was known.
        const connection = yield* readRelayConnectionStrictly;
        if (connection === null) {
          // Unlinked: nothing to ask.
          yield* forget;
          return millis(LOCAL_TICK);
        }
        const intervalMillis = checkIntervalMillis(yield* readMode);
        const now = yield* Clock.currentTimeMillis;
        // A relink by any path, or the first look since start: ask at once.
        const relinked = connection.environmentCredential !== state.credential;
        if (relinked) {
          state = freshState(connection.environmentCredential);
          yield* Ref.set(attemptsLeft, IDENTITY_RECORD_ATTEMPTS);
        }
        // A clock set back would push the due time out by the whole jump:
        // check now, and measure from this answer instead.
        const clockMovedBack = state.lastAnswerAt !== null && now < state.lastAnswerAt;
        const dueAt = clockMovedBack ? now : nextCheckAt(state, intervalMillis);
        if (dueAt > now) return Math.min(millis(LOCAL_TICK), dueAt - now);

        // Only the start, a relink and a requested check retry a passing outage
        // quickly; the backoff below covers the rest.
        const urgent = relinked || state.requested;
        state.requested = false;
        const check = revocation.checkRelay();
        const answer = yield* urgent ? ConnectPhoneRevocation.withQuickRetries(check) : check;
        const answeredAt = yield* Clock.currentTimeMillis;
        state.lastAnswerAt = answeredAt;
        switch (answer._tag) {
          case "not_linked":
            yield* forget;
            break;
          case "linked":
            state.lastLinkedAt = answeredAt;
            state.failures = 0;
            yield* recordIdentity;
            break;
          case "revoked": {
            const forgotten = yield* cloudLink.unlinkRevokedElsewhere(answer.credential).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not forget this machine's revoked Persi link", {
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
            // Not forgotten: a link made since holds another credential, which
            // the next look sees as a relink.
            if (forgotten) yield* forget;
            else state.failures += 1;
            break;
          }
          case "unknown":
            state.failures += 1;
            yield* Effect.logDebug("Could not ask Persi about this machine's link", {
              failures: state.failures,
            });
            break;
        }
        return 0;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("The Persi link watch could not look", { cause }).pipe(
            Effect.as(millis(LOCAL_TICK)),
          ),
        ),
      );

      const watch = Effect.gen(function* () {
        const wait = yield* step;
        if (wait <= 0) return;
        const requested = yield* Effect.raceFirst(
          revocation.syncRequested.pipe(Effect.as(true)),
          Effect.sleep(Duration.millis(wait)).pipe(Effect.as(false)),
        );
        if (requested) state.requested = true;
      });
      return yield* forkParked(watch.pipe(Effect.forever));
    }),
  );

/**
 * {@link layerWatchReading} with the mode from this machine's own state, once
 * this server is active: the voice switch, and the session list for a live
 * Connect session. A list that cannot be read counts as live, the shorter
 * interval.
 */
export const layerWatch = Layer.unwrap(
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const voiceOn = Option.isSome(config)
      ? lockedPhoneVoiceAt(config.value.stateDir)
      : Effect.succeed(false);
    const readMode = Effect.gen(function* () {
      if (yield* voiceOn) return { lockedPhoneVoice: true, liveConnectSession: false };
      const liveConnectSession = yield* sessions.listActive().pipe(
        Effect.map((active) => active.some((session) => session.subject === CONNECT_SUBJECT)),
        Effect.catchCause((cause) =>
          Effect.logDebug("Could not read the Connect sessions for the link watch", {
            cause,
          }).pipe(Effect.as(true)),
        ),
      );
      return { lockedPhoneVoice: false, liveConnectSession };
    });
    return layerWatchReading(readMode);
  }),
);
