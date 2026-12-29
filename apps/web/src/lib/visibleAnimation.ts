interface ObservedAnimation {
  element: HTMLElement | SVGElement;
  intersecting: boolean;
}

const animations = new Map<Element, ObservedAnimation>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;

/** How long another app is in front before the lights stand still. */
const REST_AFTER_MS = 10_000;
const FOCUS_CHECK_MS = 1_000;
let focusCheck: ReturnType<typeof setInterval> | undefined;
let focusedAt = 0;
let resting = false;

function updateAnimation(animation: ObservedAnimation) {
  const running =
    animation.intersecting && document.visibilityState === "visible" && !reducedMotion?.matches;
  animation.element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
  // Without a name a light shows its still state: a full dot, a label with no light on it.
  // A spinner does not read this and keeps turning.
  animation.element.style.setProperty("--visible-animation-name", resting ? "none" : "");
}

function updateAnimations() {
  for (const animation of animations.values()) updateAnimation(animation);
}

/* One moving light keeps the window drawing for as long as an agent works, also while the person
   works in another app beside it. */
function setResting(next: boolean) {
  if (resting === next) return;
  resting = next;
  updateAnimations();
}

function wake() {
  focusedAt = performance.now();
  setResting(false);
}

/**
 * Asked every second: a focus that comes or goes inside a frame sends this window no event.
 * The desktop preview is a page of its own, so this page has no focus while the person works in
 * it. Someone who leaves for another app straight from there keeps the lights moving.
 */
function checkFocus() {
  if (document.hasFocus() || document.activeElement?.tagName === "WEBVIEW") wake();
  else setResting(performance.now() - focusedAt >= REST_AFTER_MS);
}

/** Attach to a stable animation container. All refs share visibility and motion listeners. */
export function observeVisibleAnimation(element: HTMLElement | SVGElement | null) {
  if (element === null) return;
  element.style.setProperty("--visible-animation-state", "paused");
  element.style.setProperty("--visible-animation-will-change", "auto");
  if (typeof IntersectionObserver === "undefined") return;

  if (observer === null) {
    reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotion.addEventListener("change", updateAnimations);
    document.addEventListener("visibilitychange", updateAnimations);
    window.addEventListener("focus", wake);
    focusCheck = setInterval(checkFocus, FOCUS_CHECK_MS);
    checkFocus();
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return;
      for (const entry of entries) {
        const animation = animations.get(entry.target);
        if (!animation) continue;
        animation.intersecting = entry.isIntersecting;
        updateAnimation(animation);
      }
    });
  }

  const animation = { element, intersecting: false };
  animations.set(element, animation);
  observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    observer?.unobserve(element);
    element.style.setProperty("--visible-animation-state", "paused");
    element.style.setProperty("--visible-animation-will-change", "auto");
    element.style.setProperty("--visible-animation-name", "");
    if (animations.size === 0) {
      observer?.disconnect();
      observer = null;
      reducedMotion?.removeEventListener("change", updateAnimations);
      reducedMotion = null;
      document.removeEventListener("visibilitychange", updateAnimations);
      window.removeEventListener("focus", wake);
      clearInterval(focusCheck);
    }
  };
}
