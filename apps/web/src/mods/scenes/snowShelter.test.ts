// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { measureShelters, shelterFromSnow, snowClipPath, useShelteredSnow } from "./snowShelter";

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

describe("useShelteredSnow", () => {
  interface PinRecord {
    callback: IntersectionObserverCallback;
    rootMargin: string;
    disconnected: boolean;
  }

  let root: Root;
  let container: HTMLDivElement;
  let pane: HTMLDivElement;
  let composerEl: HTMLDivElement;
  let noteEl: HTMLDivElement;
  let leaveShelter: (() => void) | undefined;
  let pins: PinRecord[];
  let frames: Map<number, FrameRequestCallback>;
  let nextFrameId: number;
  let box: { left: number; top: number; right: number; bottom: number };
  let rectSpy: ReturnType<typeof vi.fn<() => DOMRect>>;

  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  const flushFrame = async () => {
    const batch = [...frames.entries()];
    frames.clear();
    for (const [, run] of batch) run(performance.now());
    await flushMicrotasks();
  };

  const settle = async () => {
    for (let i = 0; i < 15; i++) await flushFrame();
  };

  function SnowLayer() {
    const ref = useRef<HTMLDivElement | null>(null);
    useShelteredSnow(ref);
    return createElement("div", { ref, "data-winter-snow": "full" });
  }

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    pins = [];
    frames = new Map();
    nextFrameId = 1;
    box = { left: 10, top: 350, right: 110, bottom: 430 };

    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, run);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        readonly record: PinRecord;
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          this.record = {
            callback,
            rootMargin: options?.rootMargin ?? "",
            disconnected: false,
          };
          pins.push(this.record);
        }
        observe() {}
        unobserve() {}
        disconnect() {
          this.record.disconnected = true;
        }
        takeRecords(): IntersectionObserverEntry[] {
          return [];
        }
      },
    );
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(900);

    container = document.createElement("div");
    pane = document.createElement("div");
    composerEl = document.createElement("div");
    noteEl = document.createElement("div");
    noteEl.textContent = "idle";
    rectSpy = vi.fn(
      () =>
        ({
          ...box,
          x: box.left,
          y: box.top,
          width: box.right - box.left,
          height: box.bottom - box.top,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    composerEl.getBoundingClientRect = rectSpy;
    pane.append(composerEl);
    document.body.append(pane, noteEl, container);
    leaveShelter = shelterFromSnow(composerEl);

    root = createRoot(container);
    await act(async () => {
      root.render(createElement(SnowLayer));
    });
    await settle();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    leaveShelter?.();
    pane.remove();
    noteEl.remove();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("re-pins when mutation delivers before scroll, then catches a stylesheet move", async () => {
    const layer = container.querySelector<HTMLDivElement>("[data-winter-snow]")!;
    expect(layer.style.clipPath).toBe(`path(evenodd, "${page}M10 350H110V430H10Z")`);
    const initialPins = pins.filter((pin) => !pin.disconnected);
    expect(initialPins).toHaveLength(1);
    expect(initialPins[0]!.rootMargin).toBe("-350px -1170px -470px -10px");

    // Browser order: task mutates text and changes scrollTop, microtask delivers MutationObserver,
    // then rendering dispatches scroll before animation frames run.
    noteEl.textContent = "tick";
    box = { left: 10, top: 200, right: 110, bottom: 280 };
    await flushMicrotasks();
    pane.dispatchEvent(new Event("scroll"));
    expect(layer.style.clipPath).toBe(`path(evenodd, "${page}M10 200H110V280H10Z")`);
    await settle();

    expect(initialPins[0]!.disconnected).toBe(true);
    const activePins = pins.filter((pin) => !pin.disconnected);
    expect(activePins).toHaveLength(1);
    expect(activePins[0]!.rootMargin).toBe("-200px -1170px -620px -10px");

    // A later stylesheet-only move leaves the updated pin and cuts the new position.
    box = { left: 10, top: 110, right: 110, bottom: 190 };
    activePins[0]!.callback([], {} as IntersectionObserver);
    expect(layer.style.clipPath).toBe(`path(evenodd, "${page}M10 110H110V190H10Z")`);
  });

  it("re-pins when an earlier unrelated mutation precedes scroll in the same frame", async () => {
    const layer = container.querySelector<HTMLDivElement>("[data-winter-snow]")!;
    const initialPins = pins.filter((pin) => !pin.disconnected);
    expect(initialPins).toHaveLength(1);

    // Mutation delivers before the box moves; scroll then moves the box before any frame runs.
    noteEl.textContent = "tick";
    await flushMicrotasks();
    box = { left: 10, top: 200, right: 110, bottom: 280 };
    pane.dispatchEvent(new Event("scroll"));
    expect(layer.style.clipPath).toBe(`path(evenodd, "${page}M10 200H110V280H10Z")`);
    await settle();

    expect(initialPins[0]!.disconnected).toBe(true);
    const activePins = pins.filter((pin) => !pin.disconnected);
    expect(activePins).toHaveLength(1);
    expect(activePins[0]!.rootMargin).toBe("-200px -1170px -620px -10px");

    box = { left: 10, top: 110, right: 110, bottom: 190 };
    activePins[0]!.callback([], {} as IntersectionObserver);
    expect(layer.style.clipPath).toBe(`path(evenodd, "${page}M10 110H110V190H10Z")`);
  });

  it("cuts before paint when content mutates inside a frame callback", async () => {
    const layer = container.querySelector<HTMLDivElement>("[data-winter-snow]")!;
    expect(frames.size).toBe(0);

    window.requestAnimationFrame(() => {
      const sibling = document.createElement("div");
      pane.append(sibling);
      box = { left: 10, top: 280, right: 110, bottom: 360 };
    });

    // Run only that frame and its microtask checkpoint (before any next animation frame).
    await flushFrame();
    expect(layer.style.clipPath).toBe(`path(evenodd, "${page}M10 280H110V360H10Z")`);
  });

  it("ignores style mutations on the snow layer itself", async () => {
    const layer = container.querySelector<HTMLDivElement>("[data-winter-snow]")!;
    rectSpy.mockClear();

    layer.style.opacity = "0.9";
    await flushMicrotasks();

    expect(rectSpy).not.toHaveBeenCalled();
  });
});
