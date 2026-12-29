// @effect-diagnostics globalTimers:off -- Paces rendering in the page; no Effect runs here.
/**
 * A typed character shows before the composer reacts to it.
 *
 * The editor holds the text the moment a key lands. What React works out from it (the
 * saved draft, the menus, the send button) used to run before the frame that shows the
 * character, so on a busy machine it was most of the wait for a key. An edit made by
 * typing is now reported in the first task after that frame, once for every character
 * typed since. Whatever is about to read or change the prompt reports it first: a key
 * that is not text, a click, a paste, leaving the editor, a change to the draft store.
 */
import { flushSync } from "react-dom";

export interface TypingRelease {
  /** An edit waits: report it after the frame that shows it. */
  readonly defer: () => void;
  /** Reports a waiting edit now. Returns whether one waited. */
  readonly flush: () => boolean;
}

/** A window that paints no frames (hidden, minimised) still reports within this time. */
const WITHOUT_A_FRAME_MS = 250;

const waiting = new Set<() => boolean>();

/**
 * Reports every edit an editor still holds back. Cheap when none does.
 *
 * Code that reads a draft on its own, with no key or click in front of it (after an
 * await, when the server answers, on a timer), calls this first: the draft store and
 * what React last rendered may miss the characters typed in the last frame.
 */
export function flushComposerTyping(): void {
  if (waiting.size === 0) return;
  // A copy: each report takes its editor out of the set.
  for (const flush of Array.from(waiting)) {
    try {
      flush();
    } catch (error) {
      // One editor's failed report must not stop the others, nor the caller: a store
      // change that reports first would otherwise never happen.
      surface(error);
    }
  }
}

/** Shows an error as an uncaught one without unwinding the caller. */
function surface(error: unknown): void {
  const report = (globalThis as { reportError?: (error: unknown) => void }).reportError;
  if (typeof report === "function") report(error);
  else
    queueMicrotask(() => {
      throw error;
    });
}

type PostTask = (task: () => void, options: { priority: "user-blocking" }) => Promise<unknown>;

/** Runs `task` first among the tasks that follow the frame being painted. */
function afterThisFrame(task: () => void): void {
  const postTask = (globalThis as { scheduler?: { postTask?: PostTask } }).scheduler?.postTask;
  if (typeof postTask === "function") {
    void postTask.call((globalThis as { scheduler?: unknown }).scheduler, task, {
      priority: "user-blocking",
    });
    return;
  }
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    task();
  };
  channel.port2.postMessage(0);
}

/**
 * `report` tells the composer what the editor holds now. It always reads the editor's
 * current state, so one report covers every edit made since the last.
 */
export function createTypingRelease(report: () => void): TypingRelease {
  let frame: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped whenever a wait ends, so a task posted for an earlier wait does nothing. */
  let wait = 0;
  let isWaiting = false;

  const stop = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    clearTimeout(timer);
    frame = timer = undefined;
    wait += 1;
    isWaiting = false;
    waiting.delete(flush);
  };
  const flush = () => {
    if (!isWaiting) return false;
    stop();
    report();
    return true;
  };
  // React renders the report inside this task: nothing typed later can come between
  // the draft, the caret and the menus it sets.
  const release = () => {
    if (isWaiting) flushSync(flush);
  };

  return {
    defer: () => {
      if (isWaiting) return;
      isWaiting = true;
      waiting.add(flush);
      const mine = wait;
      if (typeof requestAnimationFrame === "function") {
        frame = requestAnimationFrame(() => {
          frame = undefined;
          afterThisFrame(() => {
            if (mine === wait) release();
          });
        });
      }
      timer = setTimeout(release, WITHOUT_A_FRAME_MS);
    },
    flush,
  };
}

/** A key that only changes the text: the composer's commands never act on it. */
export function isTextKey(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.isComposing) return false;
  if (event.key === "Backspace" || event.key === "Delete") return true;
  return event.key.length === 1 && !event.altKey;
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "AltGraph", "Fn"]);

/** A modifier pressed on its own: nothing acts until the key it modifies arrives. */
export function isModifierKey(event: KeyboardEvent): boolean {
  return MODIFIER_KEYS.has(event.key);
}

if (typeof window !== "undefined") {
  // Capture on the window runs before every handler in the page, so each of them
  // already sees the edit in the draft and in what React last rendered. Shift for a
  // capital letter is not worth a render inside the key event.
  window.addEventListener(
    "keydown",
    (event) => {
      if (waiting.size === 0 || isTextKey(event) || isModifierKey(event)) return;
      flushSync(flushComposerTyping);
    },
    true,
  );
  // beforeunload is where the drafts are written to storage as the window closes; this
  // module loads before the draft store, so its listener runs before that write. A
  // window that loses focus saves its drafts too. A click that code or an assistive
  // tool makes arrives with no pointerdown before it.
  for (const type of [
    "pointerdown",
    "click",
    "focusout",
    "blur",
    "paste",
    "cut",
    "copy",
    "drop",
    "beforeunload",
    "pagehide",
  ]) {
    window.addEventListener(type, flushComposerTyping, true);
  }
  document.addEventListener("visibilitychange", flushComposerTyping);
}
