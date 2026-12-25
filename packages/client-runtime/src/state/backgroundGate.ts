// @effect-diagnostics globalTimers:off -- Paces rendering in the page; no Effect runs here.
/**
 * Paces what background work publishes to a screen. Each publish renders everything that
 * reads it, in one turn nothing can interrupt, and running threads send several a second
 * that only move a row's progress or add to a step. A gate shows those together. Only what
 * is drawn passes through one: stored state, cursors and alerts follow every event.
 */
import { Atom } from "effect/reactivity";

/** After an update the screen rests for at least this many times what it took to show. */
const REST_PER_RENDER = 9;

export interface BackgroundGateOptions {
  /** How long a change waits for the ones sent with it, when nothing else holds it back. */
  readonly gatherMs?: number;
  /** However slow the machine, what is shown is never further behind than this. */
  readonly longestRestMs?: number;
}

export interface BackgroundGate {
  /** Shows a change with the next update: once it has gathered and the screen has rested. */
  readonly hold: (key: object, publish: () => void) => void;
  /** Shows a change now, and everything held with it. */
  readonly now: (key: object, publish: () => void) => void;
  readonly drop: (key: object) => void;
  /** Shows everything held, and the next change at once. */
  readonly release: () => void;
}

export function createBackgroundGate(
  restMs: () => number,
  { gatherMs = 0, longestRestMs = 5_000 }: BackgroundGateOptions = {},
): BackgroundGate {
  const held = new Map<object, () => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let shownAt = Number.NEGATIVE_INFINITY;
  /** Until when the lists rest from an update that was slow to render. */
  let restedAt = Number.NEGATIVE_INFINITY;
  const stopWaiting = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const flush = () => {
    stopWaiting();
    if (held.size === 0) return;
    const publishes = [...held.values()];
    held.clear();
    // Set first: what this publish itself holds back waits for the next update.
    const startedAt = (shownAt = performance.now());
    const rest = () => {
      shownAt = performance.now();
      const earned = Math.min(longestRestMs, (shownAt - startedAt) * REST_PER_RENDER);
      restedAt = Math.max(restedAt, shownAt + earned);
    };
    try {
      Atom.batch(() => {
        for (const publish of publishes) publish();
      });
    } finally {
      rest();
      // React renders in a microtask it queued while this published, so before this one.
      queueMicrotask(rest);
    }
  };
  // The timer runs this again: a render that ended after it was set may have earned more rest.
  const showWhenRested = () => {
    stopWaiting();
    const wait = Math.max(restedAt, shownAt + restMs()) - performance.now();
    if (wait <= 0) flush();
    else timer = setTimeout(showWhenRested, wait);
  };
  return {
    hold: (key, publish) => {
      held.set(key, publish);
      if (timer !== undefined) return;
      if (gatherMs > 0) timer = setTimeout(showWhenRested, gatherMs);
      else showWhenRested();
    },
    now: (key, publish) => {
      held.set(key, publish);
      flush();
    },
    drop: (key) => {
      held.delete(key);
      if (held.size === 0) stopWaiting();
    },
    release: () => {
      shownAt = restedAt = Number.NEGATIVE_INFINITY;
      flush();
    },
  };
}

/**
 * `source` as the screen shows it: a change `mayWait` accepts goes through the gate, any other
 * shows in the same turn. What is shown is always the newest value, never one passed over.
 */
export function gated<A>(
  source: Atom.Atom<A>,
  gate: BackgroundGate,
  mayWait: (shown: A, next: A) => boolean,
): Atom.Atom<A> {
  return Atom.make((get) => {
    const key = {};
    let shown = get.once(source);
    const publish = () => {
      shown = get.once(source);
      get.setSelf(shown);
    };
    get.addFinalizer(() => gate.drop(key));
    get.subscribe(source, (next) => {
      if (next === shown) gate.drop(key);
      else if (mayWait(shown, next)) gate.hold(key, publish);
      else gate.now(key, publish);
    });
    return shown;
  });
}
