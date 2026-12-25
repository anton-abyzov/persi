import { createBackgroundGate } from "@specweave-studio/client-runtime/state/threads";

const canHide = typeof document !== "undefined";
/**
 * The progress of running threads reaches the lists about once a second, and every five
 * while nobody can see them. Coming back to the window shows whatever is waiting.
 */
export const listGate = createBackgroundGate(() => (canHide && document.hidden ? 5_000 : 1_000));
if (canHide)
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) listGate.release();
  });
