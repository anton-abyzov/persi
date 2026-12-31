import { expect, it } from "vite-plus/test";

import { boardThreadTotals, type BoardThreadPlacement } from "./boardThreadTotals";

it("accounts for every Waiting and Stopped thread once, wherever its increment is", () => {
  const placements: BoardThreadPlacement[] = [
    { group: "Waiting", incrementId: "0001-open" },
    { group: "Waiting", incrementId: null },
    { group: "Stopped", incrementId: "0001-open" },
    { group: "Stopped", incrementId: "0002-done" },
    { group: "Stopped", incrementId: "0003-unlisted" },
    { group: "Stopped", incrementId: null },
    // Other groups are not counted.
    { group: "Working", incrementId: "0001-open" },
    { group: "Needs you", incrementId: null },
  ];
  expect(boardThreadTotals(placements, new Set(["0001-open"]))).toEqual({
    waiting: { total: 2, onOpenCards: 1, onOtherIncrements: 0, noIncrement: 1 },
    stopped: { total: 4, onOpenCards: 1, onOtherIncrements: 2, noIncrement: 1 },
  });
});
