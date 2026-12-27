/**
 * Motion for state changes (1750): a status dot settles once when its state
 * changes, the card around it lifts when its worker starts, and a handover
 * badge fades to its new state.
 *
 * One observer for the whole window, watching two attributes. It hears only
 * attribute changes on elements that already exist, so nothing plays when a
 * row mounts or when history scrolls into view, and a snapshot that repeats
 * the same states changes nothing. Each effect is one compositor animation
 * (transform and opacity) started once; there is no per-frame work here and no
 * React state.
 *
 * `data-tone` is also set on whole rows, bars and labels. Only the dot and the
 * handover badge move: scaling a row would be a jolt, not a signal.
 */

/** More changes than this in one batch is a bulk update (filter, reconnect): skip it. */
export const MAX_ANIMATED_CHANGES = 40;

const WATCHED = ["data-tone", "data-handoff"] as const;
/** The one kind of element each watched attribute may move. */
const MOVES: Readonly<Record<string, string>> = {
  "data-tone": "sws-dot",
  "data-handoff": "sws-handoff-badge",
};

export interface ToneChange {
  readonly target: Element;
  readonly attribute: string;
  readonly from: string | null;
  readonly to: string | null;
}

/**
 * The changes worth animating: a real value change on a dot or a handover
 * badge, and none at all in a bulk update, under reduced motion or in a
 * window nobody is looking at.
 */
export function changesToAnimate(
  changes: ReadonlyArray<ToneChange>,
  still: boolean,
): ReadonlyArray<ToneChange> {
  if (still) return [];
  const real = changes.filter((change) => {
    const moves = MOVES[change.attribute];
    return (
      moves !== undefined &&
      change.from !== null &&
      change.to !== null &&
      change.from !== change.to &&
      change.target.classList.contains(moves)
    );
  });
  return real.length > MAX_ANIMATED_CHANGES ? [] : real;
}

const SETTLE: Keyframe[] = [
  { transform: "scale(1.9)", opacity: 0.35 },
  { transform: "none", opacity: 1 },
];
const FADE: Keyframe[] = [{ opacity: 0.4 }, { opacity: 1 }];
const LIFT: Keyframe[] = [
  { transform: "translateY(4px)", opacity: 0.6 },
  { transform: "none", opacity: 1 },
];
const TIMING: KeyframeAnimationOptions = {
  duration: 280,
  easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
};

function play(change: ToneChange): void {
  const { target } = change;
  if (typeof target.animate !== "function") return;
  if (change.attribute === "data-handoff") {
    target.animate(FADE, TIMING);
    return;
  }
  target.animate(SETTLE, TIMING);
  if (change.to === "working") target.closest(".sws-thread-card")?.animate(LIFT, TIMING);
}

let stop: (() => void) | null = null;

/**
 * Starts the observer; returns a function that stops it. A second call
 * replaces the first, so a hot reload never stacks observers. Safe to call
 * where there is no DOM.
 */
export function installToneMotion(root: Node | null = globalThis.document?.body ?? null): () => void {
  stop?.();
  stop = null;
  if (!root || typeof MutationObserver === "undefined") return () => {};
  const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  const observer = new MutationObserver((records) => {
    const still = reduced?.matches === true || globalThis.document?.hidden === true;
    if (still) return;
    const changes = records.flatMap((record): ToneChange[] =>
      record.type === "attributes" && record.attributeName && record.target instanceof Element
        ? [
            {
              target: record.target,
              attribute: record.attributeName,
              from: record.oldValue,
              to: record.target.getAttribute(record.attributeName),
            },
          ]
        : [],
    );
    for (const change of changesToAnimate(changes, false)) play(change);
  });
  observer.observe(root, {
    subtree: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: [...WATCHED],
  });
  stop = () => observer.disconnect();
  return stop;
}
