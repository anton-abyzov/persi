/**
 * What a turn start does when a thread's folder is gone and no repository
 * that owns it has the thread's branch: the sentence the run settles with,
 * and whether the thread has so little behind it that a new folder on a new
 * branch loses nothing.
 *
 * @module missingWorktreeFreshStart
 */
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ContextTransfer,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
} from "@specweave-studio/contracts";
import { isTemporaryWorktreeBranch } from "@specweave-studio/shared/git";

/**
 * True only for a thread that never ran anything: no run other than this one
 * ever started, no provider holds a session for it, it was not forked from or
 * handed history by another thread or machine, and its branch still has the name Persi
 * gave it. Anything unclear counts as work.
 */
export function canStartOnFreshBranch(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "branch" | "forkedFrom"> & {
    readonly lineage: Pick<OrchestrationV2AppThread["lineage"], "parentThreadId">;
    readonly historyOrigin?: OrchestrationV2AppThread["historyOrigin"];
    readonly continuationOrigin?: OrchestrationV2AppThread["continuationOrigin"];
    readonly origin?: { readonly kind: string } | undefined;
    readonly execution?: OrchestrationV2AppThread["execution"];
    readonly movedFrom?: OrchestrationV2AppThread["movedFrom"];
  };
  readonly currentRunId: string;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "startedAt"> & { readonly id: string }>;
  readonly providerThreads: ReadonlyArray<Pick<OrchestrationV2ProviderThread, "nativeThreadRef">>;
  readonly contextHandoffs: ReadonlyArray<Partial<OrchestrationV2ContextHandoff>>;
  readonly contextTransfers: ReadonlyArray<Partial<OrchestrationV2ContextTransfer>>;
}): boolean {
  const { thread } = input;
  return (
    thread.branch !== null &&
    isTemporaryWorktreeBranch(thread.branch) &&
    input.runs.every((run) => run.id === input.currentRunId || run.startedAt === null) &&
    input.providerThreads.every((providerThread) => providerThread.nativeThreadRef === null) &&
    thread.forkedFrom === null &&
    thread.lineage.parentThreadId === null &&
    thread.historyOrigin === undefined &&
    thread.continuationOrigin === undefined &&
    // Work sent from another machine arrives with its history in the first
    // message. Only team rules give it an origin; every received or moved
    // thread gets an execution record.
    thread.origin?.kind !== "fleet_machine" &&
    (thread.execution === undefined || thread.execution === null) &&
    // A move or a handoff here carries work even when its execution record
    // was not written.
    (thread.movedFrom === undefined || thread.movedFrom === null) &&
    input.contextHandoffs.length === 0 &&
    input.contextTransfers.length === 0
  );
}

/**
 * Says where the branch was looked for and how to bring it back, never that
 * someone deleted it: Persi only knows it did not find it there.
 */
export function missingWorktreeBranchMessage(input: {
  readonly worktreePath: string;
  readonly branch: string;
  readonly checkedRepositories: ReadonlyArray<string>;
  /** The repository the folder's owner record names, when there is one. */
  readonly ownerRecord: string | null;
}): string {
  const checked = input.checkedRepositories;
  const places =
    checked.length <= 1
      ? (checked[0] ?? "the repositories it checked")
      : `${checked.slice(0, -1).join(", ")} or ${checked.at(-1)}`;
  const repair =
    input.ownerRecord !== null && checked.includes(input.ownerRecord)
      ? input.ownerRecord
      : checked[0];
  const command =
    repair === undefined
      ? `git branch ${input.branch} <commit>`
      : `git -C ${repair} branch ${input.branch} <commit>`;
  return (
    `This thread's folder ${input.worktreePath} is not there, ` +
    `and Persi could not find its branch ${input.branch} in ${places}. ` +
    `To continue here, run ${command} with the commit it was on, then send again. ` +
    "Otherwise use the project folder, resolve the thread, or continue in a new thread."
  );
}

/**
 * Says the folder's recorded repository could not be reached, so Persi did
 * not recreate the folder from another clone; sending again retries.
 */
export function unreachableOwnerMessage(input: {
  readonly worktreePath: string;
  readonly branch: string;
  readonly repository: string;
}): string {
  return (
    `This thread's folder ${input.worktreePath} is not there, and the repository it was made from, ` +
    `${input.repository}, could not be reached, so Persi did not recreate it on ${input.branch} ` +
    "from another clone. Reconnect that repository (for example, mount its drive) and send again. " +
    "Otherwise use the project folder or resolve the thread."
  );
}
