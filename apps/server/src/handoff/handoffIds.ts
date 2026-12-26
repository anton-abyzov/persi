// @effect-diagnostics nodeBuiltinImport:off - a synchronous digest of an id, inside pure functions.
/**
 * Ids as a handoff sends them. A thread started by another thread carries its
 * parent's id inside its own, and its run ids carry both, so real ids have no
 * useful ceiling, while the peer contracts do and machines on earlier releases
 * keep enforcing it. A longer id is sent as its start plus a digest of the
 * whole: the same id always gives the same text, on every machine.
 */
import * as NodeCrypto from "node:crypto";

/** What `ThreadSideEffect.turnKey` and `HandoffCheckpoint.turnKey` take. */
export const TURN_KEY_MAX = 300;
/** What `HandoffTransferTrigger.runId` takes. */
const TRIGGER_RUN_ID_MAX = 256;
/** What `ThreadSideEffect.target` takes. */
const SIDE_EFFECT_TARGET_MAX = 1000;

export function boundedHandoffId(id: string, max: number): string {
  if (id.length <= max) return id;
  const digest = `#sha256:${NodeCrypto.createHash("sha256").update(id).digest("hex")}`;
  return `${id.slice(0, max - digest.length)}${digest}`;
}

/**
 * The idempotency key of one turn. A continuation inherits the key of the run
 * it resumes, so side effects the source already recorded are found again.
 */
export const threadTurnKey = (threadId: string, runId: string): string =>
  boundedHandoffId(`${threadId}/${runId}`, TURN_KEY_MAX);

/** The run an automatic move names, compared in this form on both sides. */
export const triggerRunId = (runId: string): string => boundedHandoffId(runId, TRIGGER_RUN_ID_MAX);

/** What a side effect acted on, as the journal keeps it and looks it up. */
export const sideEffectTarget = (target: string): string =>
  boundedHandoffId(target, SIDE_EFFECT_TARGET_MAX);
