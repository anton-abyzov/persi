import { createBackgroundGate } from "@specweave-studio/client-runtime/state/threads";

const canHide = typeof document !== "undefined";
/**
 * The progress of running threads reaches the lists about once a second, and every five
 * while nobody can see them. Coming back to the window shows whatever is waiting.
 */
export const listGate = createBackgroundGate(() => (canHide && document.hidden ? 5_000 : 1_000));
/**
 * One step of an agent reaches an open thread as two to four events within milliseconds, and
 * each of them drew the conversation. They wait a frame for each other, and after a drawing
 * the thread rests, so a busy agent leaves the window's time to the person.
 */
export const stepGate = createBackgroundGate(() => 50, { gatherMs: 16, longestRestMs: 500 });
if (canHide)
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    listGate.release();
    stepGate.release();
  });
