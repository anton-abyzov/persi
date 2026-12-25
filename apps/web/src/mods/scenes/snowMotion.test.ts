import { describe, expect, it } from "vite-plus/test";

import {
  decideSnow,
  framesAreSlow,
  snowHeldBackBy,
  isSnowStoppedBySlowFrames,
  setSnowStoppedBySlowFrames,
} from "./snowMotion";

const desktop = { reducedMotion: false, saveData: false, cores: 10, memoryGb: 8, narrow: false };

describe("decideSnow", () => {
  it("stays still under reduced motion, data saving or on a very small machine", () => {
    expect(decideSnow({ ...desktop, reducedMotion: true })).toBe("still");
    expect(decideSnow({ ...desktop, saveData: true })).toBe("still");
    expect(decideSnow({ ...desktop, cores: 2 })).toBe("still");
    expect(decideSnow({ ...desktop, memoryGb: 2 })).toBe("still");
  });

  it("is lighter on a phone or a modest machine, full elsewhere, also when the browser says nothing", () => {
    expect(decideSnow({ ...desktop, narrow: true })).toBe("light");
    expect(decideSnow({ ...desktop, cores: 4 })).toBe("light");
    expect(decideSnow(desktop)).toBe("full");
    expect(decideSnow({ ...desktop, cores: undefined, memoryGb: undefined })).toBe("full");
  });
});

describe("snowHeldBackBy", () => {
  it("names the reason a person can act on, and none where snow may fall", () => {
    expect(snowHeldBackBy({ ...desktop, reducedMotion: true, cores: 2 })).toBe("reduced-motion");
    expect(snowHeldBackBy({ ...desktop, memoryGb: 2 })).toBe("device");
    expect(snowHeldBackBy({ ...desktop, narrow: true })).toBeNull();
  });
});

describe("framesAreSlow", () => {
  it("accepts a page held at 30 frames a second and a few dropped frames", () => {
    expect(framesAreSlow(Array.from({ length: 60 }, () => 33.4))).toBe(false);
    expect(framesAreSlow(Array.from({ length: 60 }, (_, i) => (i % 10 === 0 ? 90 : 16.7)))).toBe(
      false,
    );
  });

  it("reports a window that cannot keep up, but not one that was only paused", () => {
    expect(framesAreSlow(Array.from({ length: 60 }, (_, i) => (i % 3 === 0 ? 70 : 16.7)))).toBe(
      true,
    );
    expect(framesAreSlow(Array.from({ length: 60 }, () => 5_000))).toBe(false);
  });
});

describe("setSnowStoppedBySlowFrames", () => {
  it("keeps what the falling snow last told", () => {
    expect(isSnowStoppedBySlowFrames()).toBe(false);
    setSnowStoppedBySlowFrames(true);
    expect(isSnowStoppedBySlowFrames()).toBe(true);
    setSnowStoppedBySlowFrames(false);
    expect(isSnowStoppedBySlowFrames()).toBe(false);
  });
});
