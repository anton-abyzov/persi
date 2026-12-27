import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
  RunId,
} from "@specweave-studio/contracts";
import { isSafeguardRefusalFailure } from "@specweave-studio/shared/orchestrationV2ThreadError";

/**
 * What a turn start needs to know about messages a model's safeguards
 * declined. A declined turn stays in its native session, so every later turn
 * resumed there is declined too: the thread would be stuck on that provider.
 * Nothing here resends a declined message or touches the stored history.
 */
export interface SafeguardRefusalState {
  /** Runs that ended in a refusal, on any provider thread of the app thread. */
  readonly refusedRunIds: ReadonlySet<RunId>;
  /** The provider thread's current native session holds a declined turn. */
  readonly sessionHoldsRefusal: boolean;
}

export function safeguardRefusalState(input: {
  readonly history: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "rootNodeId">>;
  readonly attempts: ReadonlyArray<
    Pick<OrchestrationV2RunAttempt, "runId" | "providerThreadId" | "nativeThreadId">
  >;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">;
}): SafeguardRefusalState {
  const rootNodeByFailedRun = new Map(
    input.history.filter((run) => run.status === "failed").map((run) => [run.id, run.rootNodeId]),
  );
  const refusedRunIds = new Set<RunId>();
  for (const item of input.items) {
    if (item.type !== "error" || item.runId === null) continue;
    // Only the run's own terminal failure; a subagent's is not the session's.
    if (rootNodeByFailedRun.get(item.runId) !== item.nodeId) continue;
    if (isSafeguardRefusalFailure(item.failure)) refusedRunIds.add(item.runId);
  }
  const nativeId = input.providerThread.nativeThreadRef?.nativeId ?? null;
  const sessionHoldsRefusal =
    nativeId !== null &&
    input.attempts.some(
      (attempt) =>
        attempt.providerThreadId === input.providerThread.id &&
        attempt.nativeThreadId === nativeId &&
        refusedRunIds.has(attempt.runId),
    );
  return { refusedRunIds, sessionHoldsRefusal };
}

/** The history handed to a fresh native session: everything but the declined runs. */
export function withoutRefusedRuns<Item extends { readonly runId: RunId | null }>(
  items: ReadonlyArray<Item>,
  refusedRunIds: ReadonlySet<RunId>,
): ReadonlyArray<Item> {
  if (refusedRunIds.size === 0) return items;
  return items.filter((item) => item.runId === null || !refusedRunIds.has(item.runId));
}
