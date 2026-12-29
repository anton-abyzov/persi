import { expect, it } from "vite-plus/test";
import { follow } from "./videoCut";

/** The part of a media element that matters here: play() after the end starts over. */
function video(duration: number, currentTime: number, paused: boolean) {
  return {
    duration,
    currentTime,
    paused,
    error: null,
    get ended() {
      return this.currentTime >= this.duration;
    },
    pause() {
      this.paused = true;
    },
    async play() {
      if (this.ended) this.currentTime = 0;
      this.paused = false;
    },
  };
}
const at = (v: ReturnType<typeof video>, position: number) =>
  follow(v as unknown as HTMLVideoElement, position, () => expect.unreachable());

it("leaves an insert that ended a moment before the cut on its last frame", () => {
  const insert = video(1.5, 1.5, true);
  at(insert, 1.48);
  expect(insert).toMatchObject({ currentTime: 1.5, paused: true });
});

it("starts an ended insert again where the cut is after a seek back", () => {
  const insert = video(1.5, 1.5, true);
  at(insert, 0.4);
  expect(insert).toMatchObject({ currentTime: 0.4, paused: false });
});
