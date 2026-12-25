import { describe, expect, it } from "vite-plus/test";

import { snowClipPath } from "./snowShelter";

const page = "M-99 -99H99999V99999H-99Z";

describe("snowClipPath", () => {
  it("cuts each composer out, rounded outwards", () => {
    expect(
      snowClipPath([
        { left: 10.6, top: 20.2, right: 99.1, bottom: 60.5 },
        { left: 200, top: 0, right: 300, bottom: 40 },
      ]),
    ).toBe(`path(evenodd, "${page}M10 20H100V61H10ZM200 0H300V40H200Z")`);
  });

  it("joins composers that overlap, so neither fills the other in", () => {
    expect(
      snowClipPath([
        { left: 0, top: 0, right: 10, bottom: 10 },
        { left: 20, top: 0, right: 30, bottom: 10 },
        { left: 5, top: 5, right: 25, bottom: 20 },
      ]),
    ).toBe(`path(evenodd, "${page}M0 0H30V20H0Z")`);
  });

  it("leaves the snow whole when no composer shows", () => {
    expect(snowClipPath([])).toBe("none");
    expect(snowClipPath([{ left: 0, top: 0, right: 0, bottom: 0 }])).toBe("none");
  });
});
