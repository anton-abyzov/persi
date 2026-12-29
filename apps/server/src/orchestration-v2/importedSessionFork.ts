import type {
  OrchestrationV2AppThread,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RunAttempt,
} from "@specweave-studio/contracts";
import type * as DateTime from "effect/DateTime";

/**
 * A chat imported from a provider's own history (`import:<instance>:<native id>`)
 * still names a session another account, or the person's own CLI, may write.
 * Its first message forks that session instead of continuing it, so the
 * original is never written. Derived from what every import already stores,
 * so chats imported before this rule need no migration.
 */
export function importedSessionToFork(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "historyOrigin">;
  readonly providerThread: Pick<
    OrchestrationV2ProviderThread,
    "nativeThreadRef" | "nativeMetadata"
  >;
}): boolean {
  const { thread, providerThread } = input;
  if (thread.historyOrigin !== "v1_import" || !thread.id.startsWith("import:")) return false;
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId == null) return false;
  if (thread.id.endsWith(`:${nativeId}`)) return true;
  // A fork the program makes at its first turn (Claude) is bound before it
  // exists, so it is prepared again until settleImportFork drops the source.
  const source = providerThread.nativeMetadata?.forkSourceNativeId;
  return source !== undefined && source !== nativeId && thread.id.endsWith(`:${source}`);
}

type ImportForkTurns = {
  readonly attempts: ReadonlyArray<Pick<OrchestrationV2RunAttempt, "id" | "nativeThreadId">>;
  readonly providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "status">
  >;
};

/**
 * Drops the pending-fork source once a turn on the fork completed, on any
 * provider thread of the app thread: only a completed turn proves the
 * program made the fork. A turn row alone does not, because the Claude
 * adapter records one as soon as the process opens, before the CLI accepts
 * or rejects the fork. Looking across rows keeps a switch to another
 * instance from forking the original again and losing the fork's turns.
 */
export function settleImportFork<
  T extends Pick<OrchestrationV2ProviderThread, "nativeThreadRef" | "nativeMetadata">,
>(projection: ImportForkTurns, providerThread: T | undefined): T | undefined {
  if (providerThread?.nativeMetadata?.forkSourceNativeId === undefined) return providerThread;
  const forkId = providerThread.nativeThreadRef?.nativeId;
  if (forkId == null || !importForkCompleted(projection, forkId)) return providerThread;
  return withoutImportFork(providerThread);
}

function importForkCompleted(projection: ImportForkTurns, forkId: string): boolean {
  const onFork = new Set(
    projection.attempts.flatMap((attempt) =>
      attempt.nativeThreadId === forkId ? [attempt.id] : [],
    ),
  );
  return projection.providerTurns.some(
    (turn) =>
      turn.status === "completed" && turn.runAttemptId !== null && onFork.has(turn.runAttemptId),
  );
}

/** The provider thread with no fork still to make, for a fresh native session. */
export function withoutImportFork<T extends Pick<OrchestrationV2ProviderThread, "nativeMetadata">>(
  providerThread: T,
): T {
  if (providerThread.nativeMetadata?.forkSourceNativeId === undefined) return providerThread;
  const { forkSourceNativeId: _source, ...nativeMetadata } = providerThread.nativeMetadata;
  return { ...providerThread, nativeMetadata };
}

/**
 * The imported history already in the fork: the legacy import handoff is
 * marked as held by that native session, so it is not sent again beside it.
 * A later fresh session has another native id, so the same handoff is
 * delivered to it then.
 */
export function importHistoryHeldByFork(input: {
  readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
  readonly forkNativeId: string;
  /**
   * A real native fork copies the whole original, the items a budget left out
   * of the handoff included. A session that only received the handoff's own
   * messages (false) is not credited with the omitted ones.
   */
  readonly holdsOmitted: boolean;
  readonly now: DateTime.Utc;
}): ReadonlyArray<OrchestrationV2ContextHandoff> {
  return input.handoffs
    .filter(
      (handoff) =>
        isImportHistoryHandoff(handoff) &&
        handoff.status === "ready" &&
        handoff.delivery?.nativeThreadId !== input.forkNativeId,
    )
    .map((handoff) => ({
      ...handoff,
      delivery: {
        nativeThreadId: input.forkNativeId,
        status: "injected" as const,
        itemIds: [
          ...(handoff.history?.messages.map((message) => message.itemId) ?? []),
          ...(input.holdsOmitted ? (handoff.history?.omittedItemIds ?? []) : []),
        ],
      },
      updatedAt: input.now,
    }));
}

/**
 * The importer's history already reached this native session (the fork made
 * at the first message, or a fresh session that got it). A retry after that
 * first turn failed prepares the import handoff again; sending it would wrap
 * an empty history block around the prompt, so it is taken as held too. Only
 * when the items delivered there cover every item of the new handoff: a
 * budget-limited delivery left some out, and those are still sent (the
 * per-item deduplication drops the rest).
 */
export function importHistoryInSession(input: {
  readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
  /** The handoffs about to be sent with this turn. */
  readonly pending: ReadonlyArray<OrchestrationV2ContextHandoff>;
  readonly providerThreadId: OrchestrationV2ProviderThread["id"];
  readonly nativeId: string;
}): boolean {
  const delivered = new Set(
    input.handoffs
      .filter(
        (handoff) =>
          isImportHistoryHandoff(handoff) &&
          handoff.toProviderThreadId === input.providerThreadId &&
          handoff.delivery?.nativeThreadId === input.nativeId &&
          handoff.delivery.status === "injected",
      )
      .flatMap((handoff) => handoff.delivery?.itemIds ?? []),
  );
  if (delivered.size === 0) return false;
  const ready = input.pending.filter(
    (handoff) =>
      isImportHistoryHandoff(handoff) &&
      handoff.status === "ready" &&
      handoff.delivery?.nativeThreadId !== input.nativeId,
  );
  return (
    ready.length > 0 &&
    ready.every((handoff) =>
      (handoff.history?.messages ?? []).every((message) => delivered.has(message.itemId)),
    )
  );
}

/**
 * The handoff the importer's history becomes (ContextHandoffService's
 * prepareLegacyImport): history with no source provider thread, transfer or
 * creating instance. A subagent result names its source thread and a manual
 * handoff carries no history, so neither is taken as held by the fork.
 */
function isImportHistoryHandoff(handoff: OrchestrationV2ContextHandoff): boolean {
  return (
    handoff.strategy === "manual_context" &&
    handoff.fromProviderThreadIds.length === 0 &&
    handoff.transferId === null &&
    handoff.createdByProviderInstanceId === null &&
    handoff.history !== undefined
  );
}
