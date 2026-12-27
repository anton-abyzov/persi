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
  /**
   * Runs on this provider thread that ended in a refusal. Its fresh sessions
   * never get them back as history; other providers' history is unchanged.
   */
  readonly refusedRunIds: ReadonlySet<RunId>;
  /** The provider thread's current native session holds a declined turn. */
  readonly sessionHoldsRefusal: boolean;
}

/**
 * Before the refusal had its own code, the run was stored as a generic API
 * error beside the CLI's own sentence. Read only for those stored runs.
 */
const LEGACY_REFUSAL_FAILURE_CODE = "api_error";
const LEGACY_REFUSAL_REPLY = /^API Error: .{0,120}safeguards flagged this (?:session|message)\b/u;

export function safeguardRefusalState(input: {
  readonly history: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "rootNodeId">>;
  readonly attempts: ReadonlyArray<
    Pick<OrchestrationV2RunAttempt, "runId" | "providerThreadId" | "nativeThreadId">
  >;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly providerThread: Pick<OrchestrationV2ProviderThread, "id"> & {
    readonly nativeThreadRef: { readonly nativeId: string | null } | null;
  };
}): SafeguardRefusalState {
  const rootNodeByFailedRun = new Map(
    input.history.filter((run) => run.status === "failed").map((run) => [run.id, run.rootNodeId]),
  );
  const ownAttempts = input.attempts.filter(
    (attempt) => attempt.providerThreadId === input.providerThread.id,
  );
  const ownRunIds = new Set(ownAttempts.map((attempt) => attempt.runId));
  const refusedRunIds = new Set<RunId>();
  const legacyFailed = new Set<RunId>();
  const legacyReplied = new Set<RunId>();
  for (const item of input.items) {
    if (item.runId === null || !ownRunIds.has(item.runId)) continue;
    if (item.type === "assistant_message") {
      if (LEGACY_REFUSAL_REPLY.test(item.text)) legacyReplied.add(item.runId);
      continue;
    }
    if (item.type !== "error") continue;
    // Only the run's own terminal failure; a subagent's is not the session's.
    if (rootNodeByFailedRun.get(item.runId) !== item.nodeId) continue;
    if (isSafeguardRefusalFailure(item.failure)) refusedRunIds.add(item.runId);
    else if (item.failure.code === LEGACY_REFUSAL_FAILURE_CODE) legacyFailed.add(item.runId);
  }
  for (const runId of legacyFailed) if (legacyReplied.has(runId)) refusedRunIds.add(runId);
  const nativeId = input.providerThread.nativeThreadRef?.nativeId ?? null;
  const sessionHoldsRefusal =
    nativeId !== null &&
    ownAttempts.some(
      (attempt) => attempt.nativeThreadId === nativeId && refusedRunIds.has(attempt.runId),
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
