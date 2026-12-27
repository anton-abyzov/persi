/**
 * Motion for state changes (1750): a status dot settles once when its state
 * changes, the card around it lifts in when a worker starts, and a handover
 * badge settles when its state changes.
 *
 * One observer for the whole window, watching two attributes. It hears only
 * attribute changes on elements that already exist, so nothing plays when a
 * row mounts, when history scrolls into view or when a reconnect delivers the
 * same states again. Each effect is one compositor animation (transform and
 * opacity) started once; there is no per-frame work here and no React state.
 */

/** More changes than this in one batch is a bulk update (filter, reconnect): skip it. */
export const MAX_ANIMATED_CHANGES = 40;

const WATCHED = ["data-tone", "data-handoff"] as const;

export interface ToneChange {
  readonly target: Element;
  readonly attribute: string;
  readonly from: string | null;
  readonly to: string | null;
}

/** The changes worth animating: real value changes, and none at all in a bulk update. */
export function changesToAnimate(
  changes: ReadonlyArray<ToneChange>,
  reducedMotion: boolean,
): ReadonlyArray<ToneChange> {
  if (reducedMotion) return [];
  const real = changes.filter(
    (change) => change.from !== null && change.to !== null && change.from !== change.to,
  );
  return real.length > MAX_ANIMATED_CHANGES ? [] : real;
}

const SETTLE: Keyframe[] = [
  { transform: "scale(1.9)", opacity: 0.35 },
  { transform: "none", opacity: 1 },
];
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
  target.animate(SETTLE, TIMING);
  if (change.attribute === "data-tone" && change.to === "working") {
    target.closest(".sws-thread-card")?.animate(LIFT, TIMING);
  }
}

/** Starts the observer; returns a function that stops it. Safe to call where there is no DOM. */
export function installToneMotion(root: Node | null = globalThis.document?.body ?? null): () => void {
  if (!root || typeof MutationObserver === "undefined") return () => {};
  const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  const observer = new MutationObserver((records) => {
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
    for (const change of changesToAnimate(changes, reduced?.matches === true)) play(change);
  });
  observer.observe(root, {
    subtree: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: [...WATCHED],
  });
  return () => observer.disconnect();
}
