/**
 * What a thread asks the person, as a wait reports it to the machine that
 * started the thread there: the requests still open and the decision its last
 * report left open. The rules are the shell's own (`threadShellFromProjection`
 * and `openDecisionOf`), so a request counts there exactly when it counts here.
 */
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@specweave-studio/contracts";
import {
  answeredRuntimeRequestCopy,
  supersededMessageUserInputRequest,
} from "@specweave-studio/shared/projectAttention";
import * as DateTime from "effect/DateTime";

import { openDecisionOf } from "./openDecisionNote.ts";
import { pendingPersonCards } from "./ProjectionStore.ts";

/**
 * How long a new request must have been open before it ends a wait. A Full
 * access machine answers its own approvals within moments.
 */
export const ASK_SETTLE_MS = 5_000;

export interface ThreadAsk {
  readonly id: string;
  readonly kind: string;
  readonly openedAt: number;
}

export interface ThreadAsks {
  readonly projectId: string;
  readonly requests: ReadonlyArray<{ readonly id: string; readonly kind: string }>;
  /** The decision its last report left open, and the run that report belongs to. */
  readonly decision: { readonly text: string; readonly runId: string | null } | null;
}

/** The turn items that ask the person without a runtime request of their own. */
export const PERSON_CARD_TYPES = ["secret_request", "access_request"] as const;

/**
 * Every request the thread holds open for the person. Cards come first and
 * runtime requests last, each oldest first: a thread's row shows its newest
 * runtime request, and a card only without one, so the last entry is what the
 * row on that machine shows. A thread put away asks nothing; one marked resolved asks only what came after that.
 */
export function openAsks(
  records: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "nodes" | "runtimeRequests" | "turnItems"
  >,
): ReadonlyArray<ThreadAsk> {
  const { thread } = records;
  if (thread.archivedAt != null) return [];
  const resolvedAt =
    thread.settledOverride === "settled" && thread.settledAt != null
      ? DateTime.toEpochMillis(thread.settledAt)
      : null;
  const requests = records.runtimeRequests
    .filter(
      (request) =>
        request.status === "pending" &&
        // The app answers a tool call itself.
        request.kind !== "dynamic_tool_call" &&
        !answeredRuntimeRequestCopy(request, records.runtimeRequests) &&
        !supersededMessageUserInputRequest(request, records),
    )
    .map((request) => ({
      id: request.id as string,
      kind: request.kind as string,
      openedAt: DateTime.toEpochMillis(request.createdAt),
    }));
  const cards = pendingPersonCards(records).map((item) => ({
    id: item.id as string,
    kind: item.type === "access_request" ? "permission" : "user_input",
    openedAt: DateTime.toEpochMillis(item.startedAt ?? item.updatedAt),
  }));
  const oldestFirst = (left: ThreadAsk, right: ThreadAsk) => left.openedAt - right.openedAt;
  return [...cards.toSorted(oldestFirst), ...requests.toSorted(oldestFirst)].filter(
    (ask) => resolvedAt === null || ask.openedAt > resolvedAt,
  );
}

/**
 * The asks to report to a caller that already knows `known`, whether they
 * differ from those, and how long until a request too new to report counts.
 */
export function asksSince(
  open: ReadonlyArray<ThreadAsk>,
  known: ReadonlySet<string>,
  now: number,
): {
  readonly requests: ThreadAsks["requests"];
  readonly changed: boolean;
  readonly settlesInMs: number | null;
} {
  const wait = (ask: ThreadAsk) =>
    known.has(ask.id)
      ? 0
      : // A clock set back must not hold a request longer than a new one.
        Math.min(ASK_SETTLE_MS, Math.max(0, ask.openedAt + ASK_SETTLE_MS - now));
  const requests = open.filter((ask) => wait(ask) === 0);
  const pending = open.filter((ask) => wait(ask) > 0);
  return {
    requests: requests.map(({ id, kind }) => ({ id, kind })),
    changed: requests.length !== known.size || requests.some((ask) => !known.has(ask.id)),
    settlesInMs: pending.length === 0 ? null : Math.min(...pending.map(wait)),
  };
}

/**
 * The decision as a loaded thread would count it: not while the thread works
 * again, and not once it is resolved or put away.
 */
export function openDecision(
  shell: OrchestrationV2ThreadShell | null | undefined,
): ThreadAsks["decision"] {
  if (
    !shell ||
    shell.activeRunId !== null ||
    shell.settledOverride === "settled" ||
    shell.archivedAt != null ||
    shell.deletedAt != null
  )
    return null;
  // The report's own words, untrimmed: a loaded thread's alert is keyed on them.
  return openDecisionOf(shell) === null
    ? null
    : { text: shell.reportedBlocker!, runId: shell.latestRunId };
}
