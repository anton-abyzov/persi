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

/** Sets the least fold level at which the row fits, and returns it. */
export function fitHeaderFold(header: HTMLElement): number {
  let level = 0;
  header.dataset.fold = "0";
  while (level < HEADER_FOLD_LEVELS && !headerRowFits(header)) {
    level += 1;
    header.dataset.fold = String(level);
  }
  return level;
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

/**
 * Puts focus back on `fallback` once what a hidden trigger is about to open closes: the
 * trigger cannot take focus, so it would land on the page body. Call before pressing it.
 * It follows the popup's own nodes, not the trigger's `aria-expanded`, which flips before
 * a closing popup leaves the page and which a menu inside a tooltip never sets.
 */
function returnFocusOnClose(fallback: HTMLElement | null) {
  if (!fallback || typeof MutationObserver === "undefined") return;
  const opened = new Set<Node>();
  const stop = () => {
    watch.disconnect();
    document.removeEventListener("focusin", onFocus);
  };
  const watch = new MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes) opened.add(node);
    if (opened.size === 0 || [...opened].some((node) => node.isConnected)) return;
    stop();
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body) fallback.focus();
    });
  });
  // The person moved on: nothing to put back.
  const onFocus = (event: FocusEvent) => {
    const target = event.target as Node;
    // The popup may take focus before the observer hears of it.
    for (const record of watch.takeRecords())
      for (const node of record.addedNodes) opened.add(node);
    if (target !== fallback && ![...opened].some((node) => node.contains(target))) stop();
  };
  watch.observe(document.body, { childList: true });
  document.addEventListener("focusin", onFocus);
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
