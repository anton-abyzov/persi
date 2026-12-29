import { expect, it } from "vite-plus/test";
import { SpaceSwipe } from "./screenViewerSpaces.logic";

const wheel = (timeStamp: number, deltaX: number, deltaY = 0) => ({
  timeStamp,
  deltaX,
  deltaY,
  deltaMode: 0,
  ctrlKey: false,
  shiftKey: false,
  metaKey: false,
  altKey: false,
  buttons: 0,
});

it("switches on the crossing sample, then absorbs the rest of the burst and its momentum", () => {
  const swipe = new SpaceSwipe();
  expect(swipe.take(wheel(0, 20))).toBeNull();
  expect(swipe.take(wheel(16, 48, 4))).toBe("space_right");
  for (const t of [32, 80, 160, 250, 300, 420]) expect(swipe.take(wheel(t, 110))).toBeNull();
  expect(swipe.take({ ...wheel(800, 85), momentum: true })).toBeNull();
  expect(swipe.take(wheel(1100, -90))).toBe("space_left");
});

it("rejects jitter, vertical starts, diagonal movement, pinch, modifiers and discrete wheel steps", () => {
  for (const first of [
    wheel(0, 3, 35),
    wheel(0, 80, 65),
    { ...wheel(0, 100), ctrlKey: true },
    { ...wheel(0, 100), shiftKey: true },
    { ...wheel(0, 100), deltaMode: 1 },
    { ...wheel(0, 100), buttons: 1 },
  ]) {
    const swipe = new SpaceSwipe();
    expect(swipe.take(first)).toBeNull();
    expect(swipe.take(wheel(25, 100))).toBeNull();
    expect(swipe.take(wheel(400, 12))).toBeNull();
    expect(swipe.take(wheel(411, -12))).toBeNull();
    expect(swipe.take(wheel(422, 5))).toBeNull();
  }
});

it("does not finish an interrupted swipe after regaining focus or crossing from the apps strip", () => {
  const swipe = new SpaceSwipe();
  expect(swipe.take(wheel(0, 45))).toBeNull();
  swipe.cancel();
  expect(swipe.take(wheel(30, 70))).toBeNull();
  swipe.cancel(500);
  expect(swipe.take(wheel(520, -120))).toBeNull();
  expect(swipe.take(wheel(800, 80))).toBe("space_right");
});
