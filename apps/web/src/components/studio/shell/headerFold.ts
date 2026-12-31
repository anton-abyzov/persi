/**
 * How much of an open thread's header folds into its action menu. The header measures
 * its own row: when the controls after the title would run past its content box (into
 * the Windows window buttons, or over each other), it folds one more level, Skills and
 * Artifacts first, then Replies, Resolve and the Resolved chip, then a handoff badge,
 * then the chip row and the subagents chip. Measuring, not fixed widths, keeps any
 * count, badge, font or panel toggle inside the row on every system.
 */
import { useLayoutEffect } from "react";

import type { ThreadMenuOverflowItem } from "../../../hooks/useThreadActionMenu";

export const HEADER_FOLD_LEVELS = 4;
/** The least a cut title shows before the chip row and subagents chip fold too. */
const HEADER_TITLE_MIN_PX = 32;

/** Whether every control in the header's row ends inside its content box. */
export function headerRowFits(header: HTMLElement): boolean {
  const style = getComputedStyle(header);
  const box = header.getBoundingClientRect();
  const left = box.left + (Number.parseFloat(style.paddingLeft) || 0);
  const right = box.right - (Number.parseFloat(style.paddingRight) || 0);
  for (const child of header.children) {
    const childStyle = getComputedStyle(child);
    if (
      childStyle.display === "none" ||
      childStyle.position === "absolute" ||
      childStyle.visibility === "hidden"
    )
      continue;
    const rect = child.getBoundingClientRect();
    if (rect.width === 0) continue;
    if (rect.right > right + 0.5 || rect.left < left - 0.5) return false;
  }
  // A cut title keeps a few letters; below that the next level makes room for it.
  const title = header.querySelector<HTMLElement>(".sws-thread-head-text h2");
  if (title && title.scrollWidth > title.clientWidth && title.clientWidth < HEADER_TITLE_MIN_PX)
    return false;
  return true;
}

/**
 * The least level from 0 to `max` at which `fits` holds, set with `apply` and returned.
 * Folding only makes room, so the levels that fit run from that least one up. The search
 * starts at `current`, the level shown, and steps down or up from there. Every check
 * after a change of level lays the page out again, and a project or thread switch
 * usually keeps the level, so this costs two checks where counting up from 0 cost one
 * per level.
 */
export function fitFoldLevel(
  current: number,
  max: number,
  apply: (level: number) => void,
  fits: () => boolean,
): number {
  let level = Math.min(max, Math.max(0, current));
  apply(level);
  if (fits()) {
    while (level > 0) {
      apply(level - 1);
      if (!fits()) {
        apply(level);
        return level;
      }
      level -= 1;
    }
    return 0;
  }
  while (level < max) {
    level += 1;
    apply(level);
    if (fits()) break;
  }
  return level;
}

/** The level a `data-fold` value names: its last entry, or 0 when it names none. */
export function shownFoldLevel(value: string | undefined): number {
  const level = Number(value?.trim().split(/\s+/).at(-1));
  return Number.isInteger(level) && level > 0 ? level : 0;
}

/** Sets the least fold level at which the row fits, and returns it. */
export function fitHeaderFold(header: HTMLElement): number {
  return fitFoldLevel(
    shownFoldLevel(header.dataset.fold),
    HEADER_FOLD_LEVELS,
    (level) => {
      const value = String(level);
      if (header.dataset.fold !== value) header.dataset.fold = value;
    },
    () => headerRowFits(header),
  );
}

const THREAD_HEADER_ITEMS =
  ".sws-thread-head-text, .sws-thread-head-text > *, .sws-thread-head > *";

/**
 * Keeps a header's `data-fold` in step with its width and its contents. `fit` sets the
 * level; `items` selects what can change width without the header resizing. The
 * coordinator's top bar passes its own (CoordinatorTopBar.tsx).
 */
export function useHeaderFold(
  header: HTMLElement | null,
  fit: (header: HTMLElement) => number = fitHeaderFold,
  items: string = THREAD_HEADER_ITEMS,
): void {
  useLayoutEffect(() => {
    if (!header) return;
    let queued = false;
    const measure = () => {
      if (queued) return;
      queued = true;
      // A microtask still runs before the frame paints, so the first frame already fits.
      queueMicrotask(() => {
        queued = false;
        if (header.isConnected) fit(header);
      });
    };
    fit(header);
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    const observeItems = () => {
      resize?.observe(header);
      for (const item of header.querySelectorAll(items)) resize?.observe(item);
    };
    observeItems();
    // A count, a chip or a panel toggle can appear without the header resizing.
    const mutations =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            observeItems();
            measure();
          });
    mutations?.observe(header, { childList: true, subtree: true, characterData: true });
    document.fonts?.addEventListener("loadingdone", measure);
    return () => {
      resize?.disconnect();
      mutations?.disconnect();
      document.fonts?.removeEventListener("loadingdone", measure);
    };
  }, [header, fit, items]);
}

/** The subagents chip's noun ("2 subagents", "1 workflow, 2 subagents") for its menu item. */
export function subagentsNoun(entries: ReadonlyArray<{ readonly kind?: string }>): string {
  const workflows = entries.filter((entry) => entry.kind === "workflow").length;
  const agents = entries.length - workflows;
  return [
    workflows > 0 ? `${workflows} ${workflows === 1 ? "workflow" : "workflows"}` : null,
    agents > 0 ? `${agents} ${agents === 1 ? "subagent" : "subagents"}` : null,
  ]
    .filter((part): part is string => part !== null)
    .join(", ");
}

/** How long a pressed control has to open something (a dialog may load its code first). */
const POPUP_OPENS_WITHIN_MS = 15_000;

/**
 * Puts focus back on `fallback` once what a hidden trigger is about to open closes: the
 * trigger cannot take focus, so it would land on the page body. Call before pressing it.
 * It follows the one popup that takes focus, so a tooltip coming or going means nothing,
 * and it ends as soon as the person presses or focuses anything else.
 */
function returnFocusOnClose(fallback: HTMLElement | null) {
  if (!fallback || typeof MutationObserver === "undefined") return;
  /** The popup's own child of the body, once it has focus. */
  let popup: Element | null = null;
  const closed = new MutationObserver(() => {
    if (!popup || popup.isConnected) return;
    stop();
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body) fallback.focus();
    });
  });
  const onFocus = ({ target }: FocusEvent) => {
    if (target === fallback || !(target instanceof Element) || popup?.contains(target)) return;
    const portal = target.closest("body > *");
    if (popup || !portal || portal.contains(fallback)) return stop();
    popup = portal;
    clearTimeout(expiry);
    closed.observe(document.body, { childList: true });
  };
  const onPress = ({ target }: PointerEvent) => {
    if (!popup || !(target instanceof Node) || !popup.contains(target)) stop();
  };
  const stop = () => {
    clearTimeout(expiry);
    closed.disconnect();
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("pointerdown", onPress, true);
  };
  const expiry = setTimeout(stop, POPUP_OPENS_WITHIN_MS);
  document.addEventListener("focusin", onFocus);
  document.addEventListener("pointerdown", onPress, true);
}

/**
 * Folded header controls as action-menu items. A wrapper with `data-fold-label` is one
 * item that presses its control; one without lists each of its buttons by name. Each
 * control stays laid out but hidden beside the menu, so a popover it opens anchors there.
 */
export function foldedHeaderPopovers(
  header: HTMLElement | null,
  returnFocusTo: HTMLElement | null = null,
  folds: string = ".sws-thread-head-fold",
): ThreadMenuOverflowItem[] {
  if (!header) return [];
  return [...header.querySelectorAll<HTMLElement>(folds)]
    .filter((fold) => getComputedStyle(fold).visibility === "hidden")
    .flatMap((fold) => {
      const buttons = [...fold.querySelectorAll<HTMLButtonElement>("button")];
      const labelled = fold.dataset.foldLabel;
      const entries = labelled
        ? buttons.slice(0, 1).map((button) => ({ button, label: labelled }))
        : buttons.map((button) => ({
            button,
            label: (button.getAttribute("aria-label") || button.textContent || "").trim(),
          }));
      return entries
        .filter((entry) => entry.label !== "")
        .map(({ button, label }) => ({
          label,
          ...(labelled && fold.dataset.foldIcon ? { icon: fold.dataset.foldIcon } : {}),
          disabled: button.disabled || button.getAttribute("aria-disabled") === "true",
          onSelect: () => {
            returnFocusOnClose(returnFocusTo);
            button.click();
          },
        }));
    });
}
