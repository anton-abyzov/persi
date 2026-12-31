import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellLookup,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

/**
 * Answers for one thread by id, whatever the live list carries: archived
 * threads and idle nested subagents are found, a deleted thread is told apart
 * from one this machine never had.
 */
export const lookUpThreadShell = <E1, E2>(input: {
  readonly threadId: ThreadId;
  /** Null for a deleted thread as well as an unknown one. */
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, E1>;
  /** A deleted thread keeps its record: true when one is kept for this id. */
  readonly hasThreadRecord: (threadId: ThreadId) => Effect.Effect<boolean, E2>;
}): Effect.Effect<OrchestrationV2ThreadShellLookup, E1 | E2> =>
  Effect.gen(function* () {
    const shell = yield* input.getThreadShell(input.threadId);
    if (shell !== null)
      return shell.deletedAt === null
        ? ({ status: "found", shell } as const)
        : ({ status: "deleted" } as const);
    return (yield* input.hasThreadRecord(input.threadId))
      ? ({ status: "deleted" } as const)
      : ({ status: "missing" } as const);
  });
