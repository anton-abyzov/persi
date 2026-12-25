/**
 * Keeps falling flakes off the composers.
 *
 * A composer can float over the messages, so it has no ground of its own that would hide a flake.
 * The snow layer is cut out around each composer instead. The cut is measured when something
 * moves, never on every frame.
 */
import { type RefObject, useEffect } from "react";

export interface ShelterBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** The composer around a trim: the project page's, or a chat's with the controls under it. */
const COMPOSER = '.sws-composer, [data-chat-composer-stack="true"]';
/** Unchanged frames after which a moving composer counts as settled. */
const SETTLED_FRAMES = 12;

/** Each composer on the page, with the settled snow that stands above its edge. */
const shelters = new Map<Element, Element>();
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of listeners) listener();
};

const overlap = (a: ShelterBox, b: ShelterBox) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** The part of the snow layer that stays, as a CSS `clip-path`: everything but the boxes. */
export function snowClipPath(boxes: ReadonlyArray<ShelterBox>): string {
  // Two holes that overlap would fill each other in, so they become one.
  const holes: ShelterBox[] = [];
  for (const box of boxes) {
    if (box.right <= box.left || box.bottom <= box.top) continue;
    let hole = {
      left: Math.floor(box.left),
      top: Math.floor(box.top),
      right: Math.ceil(box.right),
      bottom: Math.ceil(box.bottom),
    };
    for (;;) {
      const at = holes.findIndex((other) => overlap(hole, other));
      const other = holes[at];
      if (other === undefined) break;
      holes.splice(at, 1);
      hole = {
        left: Math.min(hole.left, other.left),
        top: Math.min(hole.top, other.top),
        right: Math.max(hole.right, other.right),
        bottom: Math.max(hole.bottom, other.bottom),
      };
    }
    holes.push(hole);
  }
  if (holes.length === 0) return "none";
  const cuts = holes.map((h) => `M${h.left} ${h.top}H${h.right}V${h.bottom}H${h.left}Z`);
  return `path(evenodd, "M-99 -99H99999V99999H-99Z${cuts.join("")}")`;
}

const measure = (): string =>
  snowClipPath(
    [...shelters].map(([composer, trim]) => {
      const box = composer.getBoundingClientRect();
      const snow = trim.getBoundingClientRect();
      // Settled snow that is not shown measures nothing.
      return snow.width === 0
        ? box
        : {
            left: box.left,
            right: box.right,
            top: Math.min(box.top, snow.top),
            bottom: box.bottom,
          };
    }),
  );

/** Registers the composer around `trim` for as long as the trim is on the page. */
export function useSnowShelter(trim: RefObject<Element | null>): void {
  useEffect(() => {
    const element = trim.current;
    const composer = element?.closest(COMPOSER);
    if (!element || !composer) return;
    shelters.set(composer, element);
    changed();
    return () => {
      shelters.delete(composer);
      changed();
    };
  }, [trim]);
}

/** Cuts the composers out of the snow layer and follows them. */
export function useShelteredSnow(layer: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    let frame = 0;
    let unchanged = 0;
    let last = "";
    const cut = () => {
      const next = measure();
      unchanged = next === last ? unchanged + 1 : 0;
      last = next;
      if (layer.current) layer.current.style.clipPath = next;
    };
    // A composer that slides to its place moves for some frames after the change.
    const follow = () => {
      frame = 0;
      cut();
      if (unchanged < SETTLED_FRAMES) frame = window.requestAnimationFrame(follow);
    };
    const remeasure = () => {
      unchanged = 0;
      if (frame === 0) frame = window.requestAnimationFrame(follow);
    };
    // Whatever moves a composer resizes it or something around it.
    const sizes = new ResizeObserver(remeasure);
    const observe = () => {
      sizes.disconnect();
      for (const composer of shelters.keys()) {
        for (let part: Element | null = composer; part; part = part.parentElement) {
          sizes.observe(part);
        }
      }
      cut();
      remeasure();
    };
    const holdsComposer = (event: Event) => {
      const { target } = event;
      if (!(target instanceof Node)) return;
      for (const composer of shelters.keys()) {
        if (target.contains(composer)) return remeasure();
      }
    };
    observe();
    listeners.add(observe);
    const moves = ["scroll", "transitionrun", "transitionend", "animationstart", "animationend"];
    for (const move of moves) {
      document.addEventListener(move, holdsComposer, { capture: true, passive: true });
    }
    return () => {
      listeners.delete(observe);
      sizes.disconnect();
      window.cancelAnimationFrame(frame);
      for (const move of moves)
        document.removeEventListener(move, holdsComposer, { capture: true });
    };
  }, [layer]);
}
