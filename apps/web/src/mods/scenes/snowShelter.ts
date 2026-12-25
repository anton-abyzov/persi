/**
 * Keeps falling flakes off the composers.
 *
 * A composer can float over the messages, so it has no ground of its own that would hide a flake.
 * The snow layer is cut out around each composer instead. The cut is measured when something
 * moves, never on every frame and never on a timer.
 *
 * A change to the page's content, a change of size, a scroll or a transition is cut in the frame
 * that shows it. A composer moved without any of those, as by a change to a style sheet, is
 * noticed after that one frame and cut in the next.
 */
import { type RefObject, useLayoutEffect } from "react";

export interface ShelterBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** Unchanged frames after which a moving composer counts as settled. */
const SETTLED_FRAMES = 12;
/** A percent apart: how far a composer has to leave its pinned box before the browser says so. */
const LEAVES_ITS_BOX = Array.from({ length: 101 }, (_, percent) => percent / 100);

/** Each composer on the page, whatever it shows: a message, a question or an approval. */
const shelters = new Set<Element>();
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

/** The cut for the composers as they stand now. */
export const measureShelters = (): string =>
  snowClipPath(
    [...shelters].map((composer) => {
      const box = composer.getBoundingClientRect();
      // Settled snow stands above the edge. Where it is not shown it measures nothing.
      const snow = composer.querySelector("[data-winter-trim]")?.getBoundingClientRect();
      return snow === undefined || snow.width === 0
        ? box
        : {
            left: box.left,
            right: box.right,
            top: Math.min(box.top, snow.top),
            bottom: box.bottom,
          };
    }),
  );

/**
 * The `ref` of every composer's outermost element, with the controls under it, and of a form in a
 * chat that a person types an answer into. The composer
 * itself registers, not its settled snow, because only a coordinator's input wears that.
 */
export function shelterFromSnow(composer: Element | null): (() => void) | undefined {
  if (composer === null) return undefined;
  shelters.add(composer);
  changed();
  return () => {
    shelters.delete(composer);
    changed();
  };
}

/** Cuts the composers out of the snow layer and follows them. */
export function useShelteredSnow(layer: RefObject<HTMLElement | null>): void {
  // Before the first paint, so no flake shows over a composer even for one frame.
  useLayoutEffect(() => {
    let frame = 0;
    let unchanged = 0;
    let last = "";
    let pins: IntersectionObserver[] = [];
    const unpin = () => {
      for (const pin of pins) pin.disconnect();
      pins = [];
    };
    const cut = () => {
      const next = measureShelters();
      unchanged = next === last ? unchanged + 1 : 0;
      last = next;
      if (unchanged === 0 && layer.current) layer.current.style.clipPath = next;
    };
    // A composer that slides to its place moves for some frames after the change.
    const follow = () => {
      frame = 0;
      cut();
      if (unchanged < SETTLED_FRAMES) frame = window.requestAnimationFrame(follow);
      else pin();
    };
    const moved = () => {
      cut();
      unchanged = 0;
      if (frame === 0) frame = window.requestAnimationFrame(follow);
    };
    const look = () => {
      if (measureShelters() !== last) moved();
    };
    // Something beside a composer can push it without resizing anything around it. Such a change to
    // the page is looked at once, right before the frame that shows it.
    const changes = new MutationObserver(() => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        look();
      });
    });
    // For any move left, each settled composer is watched through a window of exactly its own box.
    const pin = () => {
      unpin();
      const { clientWidth, clientHeight } = document.documentElement;
      for (const composer of shelters) {
        const box = composer.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        const inset = [box.top, clientWidth - box.right, clientHeight - box.bottom, box.left];
        const watch = new IntersectionObserver(look, {
          root: document,
          rootMargin: inset.map((side) => `${-Math.floor(side)}px`).join(" "),
          threshold: LEAVES_ITS_BOX,
        });
        watch.observe(composer);
        pins.push(watch);
      }
    };
    // Tells before the frame is painted, so what is cut here is in time.
    const sizes = new ResizeObserver(moved);
    const observe = () => {
      sizes.disconnect();
      for (const composer of shelters) {
        for (let part: Element | null = composer; part; part = part.parentElement) {
          sizes.observe(part);
        }
      }
      moved();
    };
    const holdsComposer = (event: Event) => {
      const { target } = event;
      if (!(target instanceof Node)) return;
      for (const composer of shelters) {
        if (target.contains(composer)) return moved();
      }
    };
    observe();
    listeners.add(observe);
    changes.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden"],
    });
    const moves = ["scroll", "transitionrun", "transitionend", "animationstart", "animationend"];
    for (const move of moves) {
      document.addEventListener(move, holdsComposer, { capture: true, passive: true });
    }
    return () => {
      listeners.delete(observe);
      sizes.disconnect();
      changes.disconnect();
      unpin();
      window.cancelAnimationFrame(frame);
      for (const move of moves)
        document.removeEventListener(move, holdsComposer, { capture: true });
    };
  }, [layer]);
}
