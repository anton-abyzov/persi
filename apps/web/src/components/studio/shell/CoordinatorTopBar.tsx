/**
 * The coordinator's top bar: the project's name on the left, its controls on the right.
 * It measures its own row, as an open thread's header does (headerFold.ts), and sets
 * `data-fold` to the least level at which nothing overlaps and the name stays readable.
 * Fixed widths cannot do this: counts, a machine tag, a busy owner's name, the font and
 * the title bar's inset all change how much room the row needs.
 *
 * Each level keeps the ones before it (shell.css, artifacts.css, machineResources.css):
 * 1 CPU and RAM as icons with values, 2 Artifacts icon-only, 3 Overview icon-only and no
 * "window" note, 4 the machine tag and the thread's artifact count shrink to icons,
 * 5 CPU over RAM, 6 Settings and Agent replies move into the More menu, 7 both Artifacts
 * buttons follow. A control that can move sits in a TopBarFold.
 */
import { type ComponentProps, type ReactNode, useState } from "react";

import { WorkspacePageHeader } from "../../WorkspacePageHeader";
import { foldedHeaderPopovers, useHeaderFold } from "./headerFold";

export const TOP_BAR_FOLD_LEVELS = 7;
/** The least a cut project name shows before one more level folds. */
const TOP_BAR_NAME_MIN_PX = 64;

const TOP_BAR_ITEMS =
  ".sws-project-id, .sws-project-id > *, .sws-top-actions, .sws-top-actions > *";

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
  return !name || name.scrollWidth <= name.clientWidth || name.clientWidth >= TOP_BAR_NAME_MIN_PX;
}

/** Sets the least fold level at which the bar fits, and returns it. */
export function fitTopBar(bar: HTMLElement): number {
  let level = 0;
  bar.dataset.fold = "0";
  while (level < TOP_BAR_FOLD_LEVELS && !topBarFits(bar)) {
    level += 1;
    bar.dataset.fold = String(level);
  }
  return level;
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
