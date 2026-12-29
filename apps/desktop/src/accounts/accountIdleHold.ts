import * as Effect from "effect/Effect";

import type { IdleUpdateSession } from "../updates/idleAppUpdate.ts";
import type { AccountIdleHold } from "./DesktopAccounts.ts";

/** Holds new work in this account's server while the hub installs an update. */
export function makeAccountIdleHold(
  session: Effect.Effect<IdleUpdateSession | null>,
  run: <A>(effect: Effect.Effect<A>) => Promise<A>,
): AccountIdleHold {
  let held: { readonly session: IdleUpdateSession; readonly token: string } | null = null;
  const release = Effect.gen(function* () {
    if (held === null) return;
    const { session: owner, token } = held;
    held = null;
    yield* owner.prepare({
      stopWork: false,
      releaseHold: true,
      holdToken: token,
      reason: "app-restart",
    });
  }).pipe(Effect.ignoreCause);
  return {
    hold: () =>
      run(
        Effect.gen(function* () {
          yield* release;
          const current = yield* session;
          if (current === null) return false;
          const answer = yield* current.prepare({
            stopWork: false,
            hold: true,
            ifIdle: true,
            reason: "app-restart",
          });
          if (answer?.held !== true || !answer.holdToken) return false;
          held = { session: current, token: answer.holdToken };
          if (answer.idle && answer.blockers.length === 0) return true;
          yield* release;
          return false;
        }).pipe(Effect.catchCause(() => Effect.succeed(false))),
      ),
    release: () => void run(release),
  };
}
