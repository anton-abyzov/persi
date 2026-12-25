import type { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import type { PointerEvent } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadState } from "./threads";

/** How long a pressed thread stays loaded without a view. The click that opens it comes long before. */
const HOLD_MS = 5_000;

/**
 * Loads a thread while the mouse button is still down on its row. A press lasts about a tenth
 * of a second, so the click finds the messages instead of drawing the thread without them,
 * asking for them and drawing it again. A touch may be the start of a scroll, and a key held
 * down asks for a menu or another window: neither loads anything.
 */
export function loadPressedThread(
  event: PointerEvent,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): void {
  if (event.button !== 0 || event.pointerType !== "mouse") return;
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const release = appAtomRegistry.mount(environmentThreadState(environmentId, threadId));
  globalThis.setTimeout(release, HOLD_MS);
}
