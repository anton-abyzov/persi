/**
 * Asks machines for a thread this window's list has no entry for. The list
 * leaves out archived threads and idle nested subagents, and never holds
 * another machine's threads, so a thread's page asks before it says "not found".
 */
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@specweave-studio/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";
import { waitForAtomValue } from "../state/waitForAtomValue";

export const THREAD_LOOKUP_TIMEOUT_MS = 8_000;

export type MachineThreadAnswer =
  | { readonly kind: "found"; readonly shell: EnvironmentThreadShell }
  | { readonly kind: "deleted" }
  | { readonly kind: "missing" }
  /** No answer: the request failed, timed out, or the machine's app is too old to know it. */
  | { readonly kind: "unavailable" };

export type ThreadRouteLookup =
  | { readonly kind: "here"; readonly shell: EnvironmentThreadShell }
  | { readonly kind: "elsewhere"; readonly environmentId: EnvironmentId }
  | { readonly kind: "deleted" }
  /** The route's machine answered that it has no such thread, and no asked machine has it. */
  | {
      readonly kind: "missing";
      readonly asked: ReadonlyArray<EnvironmentId>;
      readonly unasked: ReadonlyArray<EnvironmentId>;
    }
  /** The route's machine gave no answer, and no asked machine has the thread. */
  | { readonly kind: "unavailable"; readonly unasked: ReadonlyArray<EnvironmentId> };

/** Asks one machine now; an answer kept from before could miss a change since. */
export async function askMachineForThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  timeoutMs = THREAD_LOOKUP_TIMEOUT_MS,
): Promise<MachineThreadAnswer> {
  const atom = orchestrationEnvironment.threadShellLookup({ environmentId, input: { threadId } });
  const release = appAtomRegistry.mount(atom);
  try {
    const askedAt = Date.now();
    // A request already on its way is the fresh one; refreshing would only restart it.
    if (!appAtomRegistry.get(atom).waiting) appAtomRegistry.refresh(atom);
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom,
      predicate: (result) =>
        !result.waiting &&
        (AsyncResult.isFailure(result) ||
          (AsyncResult.isSuccess(result) && result.timestamp >= askedAt)),
      timeoutMs,
    });
    const result = appAtomRegistry.get(atom);
    if (!AsyncResult.isSuccess(result) || result.waiting || result.timestamp < askedAt)
      return { kind: "unavailable" };
    const answer = result.value;
    if (answer.status === "found")
      return { kind: "found", shell: presentThreadShell(environmentId, answer.shell) };
    return { kind: answer.status };
  } catch {
    return { kind: "unavailable" };
  } finally {
    release();
  }
}

/**
 * The route's machine first. Only when it does not have the thread are the
 * other machines asked, since a thread id names one thread across machines.
 */
export async function lookUpThreadRoute(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Other machines that can be asked now. */
  readonly reachable: ReadonlyArray<EnvironmentId>;
  /** Other machines known to this device that cannot be asked now. */
  readonly unreachable: ReadonlyArray<EnvironmentId>;
  readonly ask: (environmentId: EnvironmentId, threadId: ThreadId) => Promise<MachineThreadAnswer>;
}): Promise<ThreadRouteLookup> {
  const own = await input.ask(input.environmentId, input.threadId);
  if (own.kind === "found") return { kind: "here", shell: own.shell };
  if (own.kind === "deleted") return { kind: "deleted" };
  const others = input.reachable.filter((id) => id !== input.environmentId);
  const answers = await Promise.all(
    others.map(async (id) => ({ id, answer: await input.ask(id, input.threadId) })),
  );
  const holder = answers.find((entry) => entry.answer.kind === "found");
  if (holder) return { kind: "elsewhere", environmentId: holder.id };
  // An id names one thread across machines: deleted where it lived is deleted.
  if (answers.some((entry) => entry.answer.kind === "deleted")) return { kind: "deleted" };
  const unasked = [
    ...answers.filter((entry) => entry.answer.kind === "unavailable").map((entry) => entry.id),
    ...input.unreachable.filter((id) => id !== input.environmentId),
  ];
  if (own.kind === "unavailable") return { kind: "unavailable", unasked };
  return {
    kind: "missing",
    asked: answers.filter((entry) => entry.answer.kind !== "unavailable").map((entry) => entry.id),
    unasked,
  };
}
