import {
  EventId,
  type OrchestrationV2DomainEvent,
  RuntimeRequestId,
} from "@specweave-studio/contracts";
import { reportBlockerVerdict } from "@specweave-studio/shared/reportDocument";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { acceptRuleOf } from "./CardAnswerGate.ts";
import { messageSentByPerson } from "./messageSenderNote.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

function explicitlyResolved(text: string): boolean {
  // Unwrap only a complete bold closing line. Keep the rest of the report
  // intact so an open decision still takes precedence over the footer.
  const report = text
    .trim()
    .replace(/(^|\n)(\*\*|__)(all decisions resolved\.?)\2(\.?)$/i, "$1$3$4");
  return (
    /(?:^|\n[ \t]*\r?\n)all decisions resolved\.?$/i.test(report) &&
    reportBlockerVerdict(report)?.kind === "none"
  );
}

/**
 * A chat reply already started its own turn. Once that turn explicitly reports
 * resolution, retire its one outstanding question inside the checkpoint write.
 * Never manufacture a card answer, dispatch another turn or authorize anything.
 */
export const settledChatQuestion = (
  sql: SqlClient.SqlClient,
  store: ProjectionStoreV2Shape,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) =>
  Effect.gen(function* () {
    const end = events.find((event) => event.type === "run.updated");
    if (end?.type !== "run.updated" || end.payload.status !== "completed") return;
    const { threadId, payload: run } = end;
    if (
      run.restartContinuationOfRunId ||
      run.startMessageId ||
      run.workStartedAt ||
      run.delegatedCompletion ||
      run.sourcePlanRef
    )
      return;

    // Use the thread/status index. No history scan on ordinary checkpoints.
    const pending = yield* sql<{ id: string }>`
      SELECT runtime_request_id AS id FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id = ${threadId} AND status = 'pending' LIMIT 2`;
    const id = pending[0]?.id;
    if (pending.length !== 1 || !id?.startsWith("ask-user:")) return;
    const { request, item } = yield* store.getRuntimeResponseContext(
      threadId,
      RuntimeRequestId.make(id),
    );
    if (
      !request ||
      request.status !== "pending" ||
      request.kind !== "user_input" ||
      request.responseCapability.type !== "message" ||
      request.nativeRequestRef !== null ||
      request.access ||
      request.reopenedFromAskedAt !== undefined ||
      item?.type !== "user_input_request" ||
      item.status !== "waiting" ||
      item.responseMode !== "message" ||
      item.questions.length !== 1 ||
      item.runId === run.id ||
      acceptRuleOf({ request, item }) !== "anyone"
    )
      return;
    const question = item.questions[0];
    if (
      !question?.allowCustomAnswer ||
      question.multiSelect ||
      question.options.length !== 2 ||
      !/^(?:on [^,:?\n]+[:,]\s*)?(?:may|can|should) (?:i|we)\b/i.test(question.question.trim())
    )
      return;

    const { messages } = yield* store.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [run.id],
    });
    // A child result can arrive during a person's turn. It is neither an
    // answer nor a second steer. A turn *started* by it still fails the id check.
    const users = messages.filter(
      (message) =>
        message.role === "user" &&
        !(
          message.creationSource === "server" &&
          message.createdBy === "agent" &&
          message.delegatedCompletion
        ),
    );
    const reply = users[0];
    if (
      users.length !== 1 ||
      !reply ||
      reply.id !== run.userMessageId ||
      !messageSentByPerson(reply) ||
      (reply.creationSource !== "web" && reply.creationSource !== "mobile") ||
      reply.delegatedCompletion ||
      reply.notification ||
      reply.attachments.length ||
      DateTime.toEpochMillis(reply.createdAt) <= DateTime.toEpochMillis(request.createdAt)
    )
      return;

    // Generic status updates and "Blockers: none" cannot retire a card.
    const report = messages.at(-1);
    if (
      report?.role !== "assistant" ||
      report.creationSource !== "provider" ||
      report.streaming ||
      !explicitlyResolved(report.text)
    )
      return;
    const text = reply.text.trim();
    if (!/^(yes|no)[.!]?$/i.test(text) && !question.options.some((option) => option.label === text))
      return;

    // A second card may have been answered while the agent worked. It
    // must have been unambiguous at reply time, not just at checkpoint time.
    const at = DateTime.formatIso(reply.createdAt);
    const competing = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id = ${threadId} AND runtime_request_id <> ${id}
        AND created_at <= ${at} AND resolved_at >= ${at}
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND type IN ('access_request', 'secret_request')
        AND (status = 'waiting' OR updated_at >= ${at})
        AND json_extract(payload_json, '$.startedAt') <= ${at}
      LIMIT 1`;
    if (competing.length > 0) return;

    return {
      id: EventId.make(`${end.id}:expire-question:${reply.id}`),
      type: "runtime-request.updated",
      threadId,
      ...(item.runId === null ? {} : { runId: item.runId }),
      nodeId: request.nodeId,
      occurredAt: end.occurredAt,
      payload: { ...request, status: "expired", resolvedAt: end.occurredAt },
    } satisfies OrchestrationV2DomainEvent;
  });
