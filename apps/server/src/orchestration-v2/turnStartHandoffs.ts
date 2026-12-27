import type {
  ContextHandoffId,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ThreadProjection,
  ProviderThreadId,
  RunId,
} from "@specweave-studio/contracts";

type Handoff = OrchestrationV2ContextHandoff;
type Start = Pick<OrchestrationV2ThreadProjection, "runs" | "messages" | "providerThreads">;

export interface HandoffReference {
  readonly id: ContextHandoffId;
  readonly toProviderThreadId: ProviderThreadId;
  readonly nativeId: string | null;
}

export interface HandoffHeader extends HandoffReference {
  readonly targetRunId: RunId;
  readonly status: Handoff["status"];
}

// "ready" survives delivery. Only these runs can cause a handoff to be sent again.
export function turnHandoffTarget(start: Pick<Start, "runs" | "messages">, runId: RunId) {
  const providerId = start.runs.find((run) => run.id === runId)?.providerThreadId;
  const retry = new Set<RunId>();
  const compact = new Set<RunId>();
  const markers = new Set(
    start.messages
      .filter(
        (message) =>
          message.attachments.length === 0 && message.text.trim().toLowerCase() === "/compact",
      )
      .map((message) => message.id),
  );
  for (const run of start.runs) {
    if (run.status === "failed" || run.status === "interrupted") retry.add(run.id);
    if (run.status === "completed" && markers.has(run.userMessageId)) compact.add(run.id);
  }
  return (
    handoff: Pick<Handoff, "status" | "targetRunId" | "toProviderThreadId">,
    delivered: boolean,
  ) =>
    handoff.status === "ready" &&
    (handoff.targetRunId === runId ||
      (handoff.toProviderThreadId === providerId &&
        (retry.has(handoff.targetRunId) || (!delivered && compact.has(handoff.targetRunId)))));
}

/**
 * A single thread can hold hundreds of previous native sessions. Preserve
 * receipts for the current one, plus a small index in case resume or folder
 * binding returns a different native id. When there is no native session yet, defer
 * the legacy coverage check until the provider returns its actual id.
 */
export function turnHandoffSelection(
  start: Start,
  runId: RunId,
  headers: readonly HandoffHeader[],
) {
  const target = turnHandoffTarget(start, runId);
  const providerId = start.runs.find((run) => run.id === runId)?.providerThreadId;
  const nativeId =
    start.providerThreads.find((provider) => provider.id === providerId)?.nativeThreadRef
      ?.nativeId ?? null;
  const ids: ContextHandoffId[] = [];
  const otherHandoffs: HandoffReference[] = [];
  for (const row of headers) {
    if (
      target(row, row.nativeId !== null) ||
      (nativeId !== null && row.toProviderThreadId === providerId && row.nativeId === nativeId)
    ) {
      ids.push(row.id);
    } else {
      otherHandoffs.push({
        id: row.id,
        toProviderThreadId: row.toProviderThreadId,
        nativeId: row.nativeId,
      });
    }
  }
  return { ids, otherHandoffs };
}
