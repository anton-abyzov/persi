/**
 * The Threads pane keeps failures older than 7 days behind one "N older" line, so the
 * Failed group can sit right below Needs you without old failures camping above Working.
 * Presentation only: nothing here resolves, archives or drops a thread.
 */
import type { ThreadDelegationState } from "@specweave-studio/client-runtime/state/thread-delegation";
import type { EnvironmentThreadShell } from "@specweave-studio/client-runtime/state/shell";

import { threadActivityMs } from "./projectWorkspaceModel";
import type { ThreadPaneGroup } from "./shellModel";

export const FAILED_FOLD_AFTER_MS = 7 * 86_400_000;

/** What the pane draws: a group, or the older failures folded under Failed. */
export type ThreadPaneSection = ThreadPaneGroup & {
  /** Stable across renders; the fold, the row cap and the DOM ids hang on it. */
  readonly key: string;
  /** Every thread of the group, counted before the fold took the older ones out. */
  readonly total: number;
  /** The failures behind the "N older" line. */
  readonly older: boolean;
};

export const OLDER_FAILED_KEY = "Failed older";

const millis = (value: string | null | undefined): number => {
  const ms = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : Number.NaN;
};

const latest = (times: readonly number[]): number => {
  let best = Number.NaN;
  for (const time of times) if (Number.isFinite(time) && !(time <= best)) best = time;
  return best;
};

/** When a stalled child last did anything: its run's last event, else when its run ended. */
const stallTimeMs = (child: EnvironmentThreadShell): number => {
  const run = millis(child.activeRunActivityAt);
  if (Number.isFinite(run)) return run;
  const ended = millis(child.latestRun?.completedAt);
  return Number.isFinite(ended) ? ended : millis(child.updatedAt);
};

/**
 * When the thread failed: the failed run's completion, or for a parent listed under
 * Failed for a stalled subagent, that child's last activity. Never earlier than the
 * activity time the pane sorts by, so a thread someone just wrote to does not read as old.
 * NaN when nothing dates it.
 */
export function failureTimeMs(
  thread: EnvironmentThreadShell,
  stalledChildren: readonly EnvironmentThreadShell[] = [],
): number {
  return latest([
    millis(thread.latestRun?.completedAt),
    ...(thread.runtime?.status === "failed" ? [] : stalledChildren.map(stallTimeMs)),
    threadActivityMs(thread),
  ]);
}

const putAway = (shell: EnvironmentThreadShell) =>
  shell.archivedAt != null || shell.deletedAt != null || shell.settledOverride === "settled";

/** Subagents rarely nest deeply; the cap only stops a malformed cycle. */
const MAX_DEPTH = 16;

/**
 * The time function for one render. A parent listed for a stall is dated by the latest
 * activity anywhere under its stalled children, because a child is listed for a stall
 * below it too. A stalled child that is not among `shells` leaves the parent undated, so
 * it is shown rather than folded on a guess.
 */
export function failureTimeResolver(
  shells: readonly EnvironmentThreadShell[],
  delegation: ReadonlyMap<string, ThreadDelegationState> | undefined,
): (thread: EnvironmentThreadShell) => number {
  let byKey: Map<string, EnvironmentThreadShell> | null = null;
  let childrenOf: Map<string, EnvironmentThreadShell[]> | null = null;
  const index = () => {
    if (byKey !== null && childrenOf !== null) return { byKey, childrenOf };
    byKey = new Map();
    childrenOf = new Map();
    for (const shell of shells) {
      byKey.set(`${shell.environmentId}:${shell.id}`, shell);
      const parentId = shell.lineage?.parentThreadId;
      // Only live subagents carry a stall: a fork, or a thread put away, dates nothing.
      if (!parentId || shell.lineage.relationshipToParent !== "subagent" || putAway(shell))
        continue;
      const parentKey = `${shell.environmentId}:${parentId}`;
      const siblings = childrenOf.get(parentKey);
      if (siblings) siblings.push(shell);
      else childrenOf.set(parentKey, [shell]);
    }
    return { byKey, childrenOf };
  };
  return (thread) => {
    const stalled = delegation?.get(`${thread.environmentId}:${thread.id}`)?.stalled ?? [];
    if (stalled.length === 0 || thread.runtime?.status === "failed") return failureTimeMs(thread);
    const loaded = index();
    const subtree: EnvironmentThreadShell[] = [];
    const seen = new Set<string>([thread.id]);
    const collect = (shell: EnvironmentThreadShell, depth: number) => {
      if (seen.has(shell.id) || depth > MAX_DEPTH) return;
      seen.add(shell.id);
      subtree.push(shell);
      for (const child of loaded.childrenOf.get(`${shell.environmentId}:${shell.id}`) ?? [])
        collect(child, depth + 1);
    };
    for (const entry of stalled) {
      // A child is listed on its parent's machine.
      const child = loaded.byKey.get(`${thread.environmentId}:${entry.threadId}`);
      if (!child) return Number.NaN;
      collect(child, 1);
    }
    return failureTimeMs(thread, subtree);
  };
}

/** A failure exactly 7 days old is still recent; one nothing dates is never folded. */
export function isOlderFailure(failedAtMs: number, nowMs: number): boolean {
  return nowMs - failedAtMs > FAILED_FOLD_AFTER_MS;
}

/**
 * The pane's groups as the sections it draws. Failed keeps its recent threads and is
 * followed by one section holding the older ones; `total` keeps the heading truthful.
 * `showAll` (a search, the unplanned list) and a missing clock fold nothing.
 */
export function foldOlderFailures(
  groups: readonly ThreadPaneGroup[],
  options: {
    readonly nowMs: number | undefined;
    readonly showAll?: boolean;
    readonly timeOf?: (thread: EnvironmentThreadShell) => number;
  },
): ThreadPaneSection[] {
  const { nowMs, showAll = false, timeOf = failureTimeMs } = options;
  const sections: ThreadPaneSection[] = [];
  for (const entry of groups) {
    const whole = { ...entry, key: entry.group, total: entry.threads.length, older: false };
    if (entry.group !== "Failed" || showAll || nowMs === undefined) {
      sections.push(whole);
      continue;
    }
    const recent: EnvironmentThreadShell[] = [];
    const older: EnvironmentThreadShell[] = [];
    for (const thread of entry.threads)
      (isOlderFailure(timeOf(thread), nowMs) ? older : recent).push(thread);
    if (older.length === 0) {
      sections.push(whole);
      continue;
    }
    sections.push(
      { ...whole, threads: recent },
      { group: "Failed", key: OLDER_FAILED_KEY, threads: older, total: older.length, older: true },
    );
  }
  return sections;
}
