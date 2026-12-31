import { expect, it } from "vite-plus/test";

import {
  boardNotDoneParts,
  boardThreadTotals,
  type BoardThreadPlacement,
} from "./boardThreadTotals";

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

const NO_CARDS = {
  needsYou: 0,
  active: 0,
  readyToPost: 0,
  review: 0,
  needsFix: 0,
  planned: 0,
  scheduled: 0,
  parked: 0,
  done: 0,
};
const words = (parts: ReturnType<typeof boardNotDoneParts>) =>
  parts.map((part) => `${part.count} ${part.label}`);

it("splits the not-done total into the open groups that hold cards, in board order", () => {
  const counts = { ...NO_CARDS, active: 9, review: 9, planned: 41, parked: 81, done: 500 };
  expect(words(boardNotDoneParts(140, counts))).toEqual([
    "9 Active",
    "9 Ready to close",
    "41 Planned",
    "81 Parked",
  ]);
  const everyGroup = {
    needsYou: 1,
    active: 2,
    readyToPost: 3,
    review: 4,
    needsFix: 5,
    planned: 6,
    scheduled: 7,
    parked: 8,
    done: 9,
  };
  expect(words(boardNotDoneParts(36, everyGroup))).toEqual([
    "1 Needs you",
    "2 Active",
    "3 Ready to post",
    "4 Ready to close",
    "5 Needs fix",
    "6 Planned",
    "7 Scheduled",
    "8 Parked",
  ]);
});

it("gives no parts when they do not add up to the total", () => {
  expect(boardNotDoneParts(140, { ...NO_CARDS, active: 2, parked: 1 })).toEqual([]);
});
