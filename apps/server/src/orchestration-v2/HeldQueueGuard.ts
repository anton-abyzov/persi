import type { OrchestrationV2Run } from "@specweave-studio/contracts";
import * as Context from "effect/Context";
import type * as Ref from "effect/Ref";

/**
 * Set around a send that must not continue a queue somebody stopped. An
 * ordinary agent send releases a held queue (see `messageReleasesHeldQueue`),
 * and another machine's agent that may only message this machine's threads does
 * not get to undo a Stop. The orchestrator checks it inside the thread's
 * command lock, where a Stop cannot land in between, and records its refusal in
 * `refused`, since the code in between wraps dispatch errors its own way.
 */
export interface HeldQueueGuardValue {
  readonly refused: Ref.Ref<boolean>;
}

export const HeldQueueGuard = Context.Reference<HeldQueueGuardValue | undefined>(
  "studio/orchestration-v2/HeldQueueGuard",
  { defaultValue: () => undefined },
);

export const hasHeldQueue = (
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "status" | "queueHeld">>,
): boolean => runs.some((run) => run.status === "queued" && run.queueHeld === true);
