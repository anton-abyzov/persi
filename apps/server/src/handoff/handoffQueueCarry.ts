/** The queued messages that go along when Away mode moves a thread. */
import type { RunId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

import { queuedRunsInDeliveryOrder } from "../orchestration-v2/QueuedRunOrder.ts";

/** A queued message Away mode carries to the continuation. */
export interface QueuedMessage {
  readonly runId: RunId;
  readonly text: string;
  readonly attachments: number;
}

/** A thread's queued messages in delivery order. A delegated child's completion stays here. */
export function queuedMessagesFrom(
  records: Parameters<typeof queuedRunsInDeliveryOrder>[0],
): ReadonlyArray<QueuedMessage> {
  return queuedRunsInDeliveryOrder(records).flatMap((run) => {
    const message = records.messages.find((entry) => entry.id === run.userMessageId);
    if (message === undefined || message.delegatedCompletion !== undefined) return [];
    return [{ runId: run.id, text: message.text, attachments: message.attachments.length }];
  });
}

/**
 * Sends queued messages to a continuation in order, each under an id a retry
 * reuses, and cancels each here once it is there. Stops at the first that
 * does not go (or carries attachments); the rest stay queued here.
 */
export const carryQueuedMessages = (input: {
  readonly queued: ReadonlyArray<QueuedMessage>;
  readonly send: (message: QueuedMessage) => Effect.Effect<boolean>;
  readonly cancel: (message: QueuedMessage) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    let sent = 0;
    for (const message of input.queued) {
      if (message.attachments > 0 || message.text.trim().length === 0) break;
      if (!(yield* input.send(message))) break;
      yield* input.cancel(message);
      sent += 1;
    }
    return queuedCarryText(sent, input.queued.length);
  });

/** What a move says about the queued messages that went with it. */
export function queuedCarryText(sent: number, total: number): string {
  if (total === 0) return "";
  if (sent === total)
    return total === 1 ? "Its queued message went too." : `Its ${total} queued messages went too.`;
  const left = total - sent;
  return sent === 0
    ? `Its ${total === 1 ? "queued message stays" : `${total} queued messages stay`} here; send ${total === 1 ? "it" : "them"} again on the other machine.`
    : `${sent} of ${total} queued messages went; ${left} stay${left === 1 ? "s" : ""} here.`;
}
