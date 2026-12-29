/**
 * The refusals of a coordinator message that both machines word: each names
 * the machine that refuses and the one it refuses (1427 AC-12).
 *
 * @module coordinatorMessageRefusals
 */
import type { HandoffPeerError } from "../handoff/handoffPeers.ts";
import { HandoffRefusal } from "../handoff/HandoffReceiver.ts";

const needsGrant = (message: string) =>
  new HandoffRefusal({ status: 403, code: "needs_grant", message, check: "grant" });

/** The revoked refusal, for the route's early grant check too. */
export const revokedMessageRefusal = (receiver: string, sender: string) =>
  needsGrant(
    `${receiver} no longer takes messages from ${sender}. The user can allow it on ${receiver} in Settings > Machines.`,
  );

/** The refusal for a sender this machine keeps no grant for. */
export const ungrantedMessageRefusal = (receiver: string, sender: string) =>
  needsGrant(
    `${receiver} takes messages only from machines it lets work here, and ${sender} has no grant on ${receiver}.`,
  );

/** The receiver's Team rules turn the sender away; `reason` is the rule's own sentence. */
export const ruledMessageRefusal = (receiver: string, sender: string, reason: string) =>
  needsGrant(`${receiver} refused ${sender}'s message: ${reason}`);

/**
 * What the sender tells its agent when its access to the receiver ended. A
 * revoke ends the sign-in too, so the receiver answers a bare 401 and cannot
 * say who it refused; the sender knows both names. Undefined for any other
 * failure, whose own sentence stands.
 */
export const endedAccessMessage = (error: HandoffPeerError, receiver: string, sender: string) =>
  error.grant === "revoked" || error.grant === "expired"
    ? revokedMessageRefusal(receiver, sender).message
    : error.grant === "none"
      ? `${receiver} takes no messages from ${sender}: ${sender} has no grant on ${receiver}.`
      : undefined;
