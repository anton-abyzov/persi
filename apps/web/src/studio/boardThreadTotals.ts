/**
 * What the Board header's lines add up to: the parts of the not-done
 * total, and how the Threads pane's Waiting and Stopped threads map onto cards.
 * The pane counts threads, the Board shows cards.
 */
import { BOARD_GROUP_LABELS, BOARD_GROUPS, type BoardGroupId } from "./projectBoardModel";
import type { ProjectThreadGroup } from "./projectWorkspaceModel";

/** Where one thread sits: its Threads pane group, and the increment it works on. */
export interface BoardThreadPlacement {
  readonly group: ProjectThreadGroup;
  readonly incrementId: string | null;
}

/** One group's threads. The last three always add up to `total`. */
export interface BoardThreadTotal {
  readonly total: number;
  readonly onOpenCards: number;
  /** On an increment that is finished, or that the Board does not list. */
  readonly onOtherIncrements: number;
  readonly noIncrement: number;
}

export interface BoardThreadTotals {
  readonly waiting: BoardThreadTotal;
  readonly stopped: BoardThreadTotal;
}

export function boardThreadTotals(
  placements: ReadonlyArray<BoardThreadPlacement>,
  openIncrementIds: ReadonlySet<string>,
): BoardThreadTotals {
  const totalOf = (group: ProjectThreadGroup): BoardThreadTotal => {
    let total = 0;
    let onOpenCards = 0;
    let noIncrement = 0;
    for (const placement of placements) {
      if (placement.group !== group) continue;
      total += 1;
      if (placement.incrementId === null) noIncrement += 1;
      else if (openIncrementIds.has(placement.incrementId)) onOpenCards += 1;
    }
    return {
      total,
      onOpenCards,
      onOtherIncrements: total - onOpenCards - noIncrement,
      noIncrement,
    };
  };
  return { waiting: totalOf("Waiting"), stopped: totalOf("Stopped") };
}

export interface BoardNotDonePart {
  readonly id: BoardGroupId;
  readonly label: string;
  readonly count: number;
}

/**
 * The open groups that make up the not-done total, in board order. Empty when
 * they do not add up to it: a search narrows the counts, not the total.
 */
export function boardNotDoneParts(
  notDone: number,
  counts: Readonly<Record<BoardGroupId, number>>,
): ReadonlyArray<BoardNotDonePart> {
  const parts = BOARD_GROUPS.filter((id) => id !== "done" && counts[id] > 0).map((id) => ({
    id,
    label: BOARD_GROUP_LABELS[id],
    count: counts[id],
  }));
  return parts.reduce((sum, part) => sum + part.count, 0) === notDone ? parts : [];
}
