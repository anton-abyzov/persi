/**
 * The coordinator's top bar: the project's name on the left, its controls on the right.
 * It measures its own row, as an open thread's header does (headerFold.ts), and folds one
 * level at a time until nothing overlaps and the name stays readable. `data-fold` lists
 * every level reached ("1 2 3", or "0"), so a style names only the level it starts at.
 * Fixed widths cannot do this: counts, a machine tag, a busy owner's name, the font and
 * the title bar's inset all change how much room the row needs.
 *
 * The levels (shell.css, artifacts.css, machineResources.css):
 * 1 CPU and RAM as icons with values, 2 Artifacts icon-only, 3 Overview icon-only and no
 * "window" note, 4 the machine tag and the thread's artifact count shrink to icons and the
 * personal tag hides,
 * 5 CPU over RAM, 6 Settings and Agent replies move into the More menu, 7 both Artifacts
 * buttons follow, 8 the waiting count is a dot. A control that can move sits in a TopBarFold.
 */
import { type ComponentProps, type ReactNode, useState } from "react";

import { WorkspacePageHeader } from "../../WorkspacePageHeader";
import { fitFoldLevel, foldedHeaderPopovers, shownFoldLevel, useHeaderFold } from "./headerFold";

export const TOP_BAR_FOLD_LEVELS = 8;
/** The least a cut project name shows before one more level folds. */
const TOP_BAR_NAME_MIN_PX = 64;

const TOP_BAR_ITEMS =
  ".sws-project-id, .sws-project-id > *, .sws-top-actions, .sws-top-actions > *";

/** How much wider the pill's wide form gets at "100%" twice, in px (MachineResourcePill). */
function readingGrowth(bar: HTMLElement): number {
  const label = bar.querySelector<HTMLElement>(".mr-pill-label");
  const widest = bar.querySelector<HTMLElement>(".mr-pill-widest");
  if (!label || !widest) return 0;
  return Math.max(0, widest.getBoundingClientRect().width - label.getBoundingClientRect().width);
}

/** Whether the name and the controls sit side by side inside the bar's content box. */
export function topBarFits(bar: HTMLElement): boolean {
  const identity = bar.querySelector<HTMLElement>(".sws-project-id");
  const actions = bar.querySelector<HTMLElement>(".sws-top-actions");
  if (!identity || !actions) return true;
  const right =
    bar.getBoundingClientRect().right -
    (Number.parseFloat(getComputedStyle(bar).paddingRight) || 0);
  const box = actions.getBoundingClientRect();
  if (box.right > right + 0.5) return false;
  // The name box never gets narrower than its icon and tags, so a full row pushes the
  // controls out on the right, which the check above sees. What is left is the name.
  const name = identity.querySelector("h1");
  const last = identity.lastElementChild;
  if (!name || !last) return true;
  // The wide reading has no fixed width. Judge it at "100%" twice, or the bar would switch
  // forms back and forth as the machine's load changes.
  const free = identity.getBoundingClientRect().right - last.getBoundingClientRect().right;
  const growth = bar.dataset.fold === "0" ? readingGrowth(bar) : 0;
  const taken = Math.max(0, growth - free);
  const whole = name.scrollWidth <= name.clientWidth && taken === 0;
  return whole || name.getBoundingClientRect().width - taken >= TOP_BAR_NAME_MIN_PX;
}

/** The `data-fold` value for a level: every level up to it, or "0". */
export function topBarFoldValue(level: number): string {
  if (level === 0) return "0";
  return Array.from({ length: level }, (_, index) => String(index + 1)).join(" ");
}

/** Sets the least fold level at which the bar fits, and returns it. */
export function fitTopBar(bar: HTMLElement): number {
  return fitFoldLevel(
    shownFoldLevel(bar.dataset.fold),
    TOP_BAR_FOLD_LEVELS,
    (level) => {
      const value = topBarFoldValue(level);
      if (bar.dataset.fold !== value) bar.dataset.fold = value;
    },
    () => topBarFits(bar),
  );
}

export type TopBarFoldIcon = "artifacts" | "replies" | "settings" | "thread-artifacts";

/**
 * A control that leaves a narrow bar for the More menu, which lists it as `label`. It
 * stays laid out, unseen, at the bar's end, so a popover it opens anchors there.
 */
export function TopBarFold(props: {
  readonly tier: 6 | 7;
  readonly label: string;
  readonly icon: TopBarFoldIcon;
  readonly children: ReactNode;
}) {
  return (
    <span
      className="sws-top-fold"
      data-fold-tier={props.tier}
      data-fold-label={props.label}
      data-fold-icon={props.icon}
    >
      {props.children}
    </span>
  );
}

/** The controls the bar around `more` has moved into that menu, in the bar's order. */
export function foldedTopBarControls(more: HTMLElement | null) {
  return foldedHeaderPopovers(
    more?.closest<HTMLElement>(".sws-topbar") ?? null,
    more,
    ".sws-top-fold",
  );
}

export function CoordinatorTopBar(props: ComponentProps<typeof WorkspacePageHeader>) {
  const [bar, setBar] = useState<HTMLElement | null>(null);
  useHeaderFold(bar, fitTopBar, TOP_BAR_ITEMS);
  return (
    <WorkspacePageHeader
      {...props}
      ref={setBar}
      className="project-topbar project-workspace-header sws-topbar"
    />
  );
}
