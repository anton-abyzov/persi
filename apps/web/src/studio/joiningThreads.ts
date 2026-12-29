import type { LogicalProjectMember } from "@specweave-studio/contracts";

/** How long a machine that has just connected may take to send its threads. */
const THREAD_LIST_WAIT_MS = 15_000;

/** The machine has not sent its threads, so nothing is known yet. The same step can work later. */
export class ThreadListUnavailableError extends Error {
  readonly _tag = "ThreadListUnavailableError";
  constructor() {
    super("The copy's machine has not sent its threads yet, so Persi could not check them.");
  }
}

/**
 * Whether a copy about to be linked has threads besides its coordinator, archived ones
 * included. A thread list that has not loaded throws, and an archive that cannot be read
 * counts as threads: neither is ever read as "no threads".
 */
export async function joiningCopyHasThreads(member: LogicalProjectMember): Promise<boolean> {
  // Loaded here only: most users of the link module never read threads.
  const { readThreadShells, waitForEnvironmentShellLive } = await import("../state/entities");
  const environmentId = member.environmentId;
  if (!(await waitForEnvironmentShellLive(environmentId, THREAD_LIST_WAIT_MS)))
    throw new ThreadListUnavailableError();
  const own = (thread: { readonly projectId: string; readonly id: string }) =>
    thread.projectId === member.projectId && thread.id !== member.coordinatorThreadId;
  if (readThreadShells().some((thread) => thread.environmentId === environmentId && own(thread)))
    return true;
  const { readArchivedThreads } = await import("../lib/archivedThreadsState");
  const archived = await readArchivedThreads(environmentId, THREAD_LIST_WAIT_MS);
  return archived === null || archived.some(own);
}
