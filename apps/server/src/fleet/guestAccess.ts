/**
 * What a machine marked "Someone else's machine" may not have, whatever scopes
 * its session carries. A join line gives every machine a management key, so the
 * key alone never says whose machine holds it; the owner's mark does (1296
 * AC-11, first slice: the owner's secrets).
 *
 * @module guestAccess
 */
import type { AuthPrincipal } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

import { coordinatorOfPrincipal } from "./workGrantPolicy.ts";
import type { WorkGrantsShape } from "./WorkGrants.ts";

/** Said to a machine that is refused one of the owner's secrets. */
export const GUEST_SECRET_REFUSAL =
  "Only the owner's own machines may do this. The owner says whose machine this is under Settings > Machines > Who can run work here.";

/**
 * Whether a paired machine's session may be given one of the owner's secrets.
 * No for a machine marked as someone else's, and no whenever that cannot be
 * told: a session that names no machine, or marks that are off or unreadable.
 * Reads the kept mark only; it never creates or settles a grant.
 */
export const machineMayReceiveSecrets = (
  grants: Pick<WorkGrantsShape, "enabled" | "peekPolicy">,
  session: { readonly principal?: AuthPrincipal | undefined },
): Effect.Effect<boolean> => {
  const machine = coordinatorOfPrincipal(session.principal);
  if (machine === undefined || !grants.enabled || grants.peekPolicy === undefined)
    return Effect.succeed(false);
  return grants.peekPolicy(machine).pipe(
    Effect.map((policy) => policy?.owner !== "other"),
    Effect.catch((error) =>
      Effect.logWarning("Could not read whose machine asks for a secret; refused.", {
        machine,
        error,
      }).pipe(Effect.as(false)),
    ),
  );
};

/**
 * The same for any session: one that acts for no other machine (the owner's own
 * window, a phone) is not what the mark is about and keeps what its scopes allow.
 */
export const sessionMayReceiveSecrets = (
  grants: Pick<WorkGrantsShape, "enabled" | "peekPolicy">,
  session: { readonly principal?: AuthPrincipal | undefined },
): Effect.Effect<boolean> =>
  session.principal?.kind === "coordinator"
    ? machineMayReceiveSecrets(grants, session)
    : Effect.succeed(true);
