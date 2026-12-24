// @effect-diagnostics globalTimers:off -- Paces rendering in the page; no Effect runs here.
/**
 * Paces what background work publishes to a screen. Each publish renders every list that
 * reads it, in one turn nothing can interrupt, and running threads send several a second
 * that only move a row's progress. A gate shows those together. Only what lists read passes
 * through one: stored state, cursors, open threads and alerts follow every event.
 */
import { Atom } from "effect/reactivity";

/** After an update the lists rest for at least this many times what it took to show. */
const REST_PER_RENDER = 9;
/** However slow the machine, a list is never further behind than this. */
const LONGEST_REST_MS = 5_000;

export interface BackgroundGate {
  /** Shows a change with the next update: now, if the last one is long enough ago. */
  readonly hold: (key: object, publish: () => void) => void;
  /** Shows a change now, and everything held with it. */
  readonly now: (key: object, publish: () => void) => void;
  readonly drop: (key: object) => void;
  /** Shows everything held. */
  readonly release: () => void;
}

export function createBackgroundGate(restMs: () => number): BackgroundGate {
  const held = new Map<object, () => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextAt = Number.NEGATIVE_INFINITY;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (held.size === 0) return;
    const publishes = [...held.values()];
    held.clear();
    const startedAt = performance.now();
    const rest = () => {
      const shownAt = performance.now();
      const earned = (shownAt - startedAt) * REST_PER_RENDER;
      nextAt = shownAt + Math.min(LONGEST_REST_MS, Math.max(restMs(), earned));
    };
    Atom.batch(() => {
      for (const publish of publishes) publish();
    });
    rest();
    // React renders in a microtask it queued while this published, so before this one.
    queueMicrotask(rest);
  };
  return {
    hold: (key, publish) => {
      held.set(key, publish);
      if (timer !== undefined) return;
      const wait = nextAt - performance.now();
      if (wait <= 0) flush();
      else timer = setTimeout(flush, wait);
    },
    now: (key, publish) => {
      held.set(key, publish);
      flush();
    },
    drop: (key) => {
      held.delete(key);
    },
    release: flush,
  };
}

/**
 * `source` as lists show it: a change `mayWait` accepts goes through the gate, any other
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
