/**
 * Per-thread caches for lists. A shell is replaced when its thread changes and
 * never edited, so what is read from one stands for as long as the shell does.
 */
import type { ThreadDelegationState } from "./threadDelegation.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  activeWatchedPullRequests,
  classifyCanonicalThreadStatus,
  threadWaitTargetId,
  type CanonicalThreadStatus,
  type CanonicalThreadStatusInput,
} from "./threadStatusEngine.ts";

const threadKeys = new WeakMap<EnvironmentThreadShell, string>();
/** `environmentId:threadId`, made once per shell: a kept string also keeps its hash. */
export function threadKeyOf(thread: EnvironmentThreadShell): string {
  let key = threadKeys.get(thread);
  if (key === undefined) threadKeys.set(thread, (key = `${thread.environmentId}:${thread.id}`));
  return key;
}

const parentKeys = new WeakMap<EnvironmentThreadShell, string>();
/** The key of the thread a subagent belongs to; call it only for a shell that has a parent. */
export function parentKeyOf(thread: EnvironmentThreadShell): string {
  let key = parentKeys.get(thread);
  if (key === undefined)
    parentKeys.set(thread, (key = `${thread.environmentId}:${thread.lineage.parentThreadId}`));
  return key;
}

const ownDependencySources = new WeakMap<EnvironmentThreadShell, boolean>();
/**
 * Whether a thread can add nodes to its own dependency graph, its subagents
 * aside: a peer it waits on, background work, a watched pull request, a receipt
 * or a reported wait. A thread with neither has an empty graph.
 */
export function hasOwnDependencySource(thread: EnvironmentThreadShell): boolean {
  let known = ownDependencySources.get(thread);
  if (known === undefined) {
    known =
      threadWaitTargetId(thread) !== null ||
      (thread.archivedAt === null &&
        thread.settledOverride !== "settled" &&
        ((thread.pendingBackgroundTasks?.length ?? 0) > 0 ||
          activeWatchedPullRequests(thread).length > 0 ||
          (thread.lifecycleSummary ?? thread.source?.lifecycleSummary ?? null) !== null ||
          Boolean(thread.reportedWait?.trim()) ||
          Boolean(thread.reportedBlocker)));
    ownDependencySources.set(thread, known);
  }
  return known;
}

type DelegatedThreads = ThreadDelegationState["working"];
const sameThreads = (left: DelegatedThreads, right: DelegatedThreads) =>
  left === right ||
  (left.length === right.length &&
    left.every(
      (entry, index) =>
        entry.threadId === right[index]!.threadId && entry.title === right[index]!.title,
    ));
const sameDelegation = (
  left: ThreadDelegationState | undefined,
  right: ThreadDelegationState | undefined,
) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    sameThreads(left.working, right.working) &&
    sameThreads(left.stalled, right.stalled) &&
    sameThreads(left.unread, right.unread));

/**
 * The span around `nowMs` in which the clock changes nothing for this thread:
 * from the last snooze end, receipt start or receipt end already reached up to
 * the next one. Those three are all the classifier compares with the time.
 */
function clockWindow(thread: EnvironmentThreadShell, nowMs: number) {
  const summary = thread.lifecycleSummary ?? thread.source?.lifecycleSummary ?? null;
  let from = Number.NEGATIVE_INFINITY;
  let until = Number.POSITIVE_INFINITY;
  for (const at of [thread.snoozedUntil, summary?.recordedAt, summary?.validUntil]) {
    const ms = at ? Date.parse(at) : Number.NaN;
    if (!Number.isFinite(ms)) continue;
    if (ms <= nowMs) from = Math.max(from, ms);
    else until = Math.min(until, ms);
  }
  return { from, until };
}

export type CachedThreadStatusInput = Omit<
  CanonicalThreadStatusInput,
  "lead" | "coordinatorThreadId" | "nowMs"
> & { readonly nowMs: number };

/**
 * `classifyCanonicalThreadStatus`, kept per shell with the inputs it read. Every
 * input the classifier reads is compared here, so a list pays only for threads
 * whose shell, children, asks, waits or clock window changed. Use one cache per
 * surface: two surfaces that pass different inputs would undo each other's.
 */
export function createThreadStatusCache(classify = classifyCanonicalThreadStatus) {
  const kept = new WeakMap<
    EnvironmentThreadShell,
    {
      readonly hostOffline: boolean;
      readonly freshness: string | undefined;
      readonly asks: boolean;
      readonly descendantWorking: boolean;
      readonly waits: string;
      readonly delegation: ThreadDelegationState | undefined;
      readonly runningSubagents: number | undefined;
      readonly dependenciesActive: boolean;
      readonly dependencyLabel: string | null;
      readonly from: number;
      readonly until: number;
      readonly status: CanonicalThreadStatus;
    }
  >();
  return (input: CachedThreadStatusInput): CanonicalThreadStatus => {
    const {
      thread,
      attentionRoot: root,
      delegation,
      dependencies,
      runningSubagents,
      nowMs,
    } = input;
    const hostOffline = input.hostOffline === true;
    const freshness = root?.freshness;
    const asks = (root?.actions.length ?? 0) > 0;
    const descendantWorking = root?.descendantWorking === true;
    const waits = root?.waits?.length ? root.waits.join(" · ") : "";
    const dependenciesActive = (dependencies?.activeCount ?? 0) > 0;
    const dependencyLabel = dependencies?.summaryLabel ?? null;
    const known = kept.get(thread);
    if (
      known !== undefined &&
      nowMs >= known.from &&
      nowMs < known.until &&
      known.hostOffline === hostOffline &&
      known.freshness === freshness &&
      known.asks === asks &&
      known.descendantWorking === descendantWorking &&
      known.waits === waits &&
      known.runningSubagents === runningSubagents &&
      known.dependenciesActive === dependenciesActive &&
      known.dependencyLabel === dependencyLabel &&
      sameDelegation(known.delegation, delegation)
    )
      return known.status;
    const status = classify(input);
    kept.set(thread, {
      hostOffline,
      freshness,
      asks,
      descendantWorking,
      waits,
      delegation,
      runningSubagents,
      dependenciesActive,
      dependencyLabel,
      ...clockWindow(thread, nowMs),
      status,
    });
    return status;
  };
}
