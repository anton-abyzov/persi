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
  needsGrant(`${receiver} refused ${sender}: ${reason}`);

/** What the sender asked of the receiver: to take a message, or a page of a report it named. */
export type MessageCall = "send" | "read";

/**
 * What the sender tells its agent when a call to the receiver failed, always
 * with both names. A revoke ends the sign-in too, so the receiver answers a
 * bare 401 and cannot say who it refused; the sender knows both names. Any
 * other failure keeps its own sentence, led by the names it leaves out.
 */
export const failedCallMessage = (
  error: Pick<HandoffPeerError, "grant" | "message">,
  call: MessageCall,
  receiver: string,
  sender: string,
) => {
  if (error.grant === "revoked" || error.grant === "expired")
    return call === "send"
      ? revokedMessageRefusal(receiver, sender).message
      : `${receiver} no longer lets ${sender} read its reports. The user can allow it on ${receiver} in Settings > Machines.`;
  if (error.grant === "none")
    return call === "send"
      ? `${receiver} takes no messages from ${sender}: ${sender} has no grant on ${receiver}.`
      : `${receiver} lets ${sender} read no reports: ${sender} has no grant on ${receiver}.`;
  if (error.message.includes(receiver) && error.message.includes(sender)) return error.message;
  return call === "send"
    ? `${sender} could not send ${receiver} this message: ${error.message}`
    : `${sender} could not read this report on ${receiver}: ${error.message}`;
};
