import { describe, expect, it } from "vite-plus/test";

import { measureShelters, shelterFromSnow, snowClipPath } from "./snowShelter";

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

describe("measureShelters", () => {
  type Box = { left: number; top: number; right: number; bottom: number };
  const part = (box: Box, trim: Element | null = null) =>
    ({
      getBoundingClientRect: () => ({ ...box, width: box.right - box.left }),
      querySelector: () => trim,
    }) as unknown as Element;
  const composer = { left: 10, top: 50, right: 110, bottom: 90 };

  it("covers a composer without settled snow, as when it shows only a question", () => {
    const leave = shelterFromSnow(part(composer));
    expect(measureShelters()).toBe(`path(evenodd, "${page}M10 50H110V90H10Z")`);
    leave?.();
    expect(measureShelters()).toBe("none");
  });

  it("covers an agent chat, whose settled snow is there but not shown", () => {
    const hidden = part({ left: 0, top: 0, right: 0, bottom: 0 });
    const leave = shelterFromSnow(part(composer, hidden));
    expect(measureShelters()).toBe(`path(evenodd, "${page}M10 50H110V90H10Z")`);
    leave?.();
  });

  it("covers the settled snow above a coordinator's input", () => {
    const trim = part({ left: 15, top: 29, right: 105, bottom: 61 });
    const leave = shelterFromSnow(part(composer, trim));
    expect(measureShelters()).toBe(`path(evenodd, "${page}M10 29H110V90H10Z")`);
    leave?.();
  });

  it("follows a composer that moves, and one that leaves while another stays", () => {
    const moving = { ...composer };
    const leaveMoving = shelterFromSnow({
      getBoundingClientRect: () => ({ ...moving, width: 100 }),
      querySelector: () => null,
    } as unknown as Element);
    const leaveOther = shelterFromSnow(part({ left: 200, top: 0, right: 300, bottom: 40 }));
    moving.top -= 20;
    moving.bottom -= 20;
    expect(measureShelters()).toBe(`path(evenodd, "${page}M10 30H110V70H10ZM200 0H300V40H200Z")`);
    leaveMoving?.();
    expect(measureShelters()).toBe(`path(evenodd, "${page}M200 0H300V40H200Z")`);
    leaveOther?.();
  });
});
