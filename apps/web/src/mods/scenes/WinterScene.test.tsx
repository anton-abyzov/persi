// @vitest-environment jsdom
import type { ModEntry } from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { StarterMod } from "../../components/settings/StarterMods";
import { useModsStore } from "../modsStore";
import { WinterSnow } from "./WinterScene";

// The cut-outs around message boxes have their own test and need a real layout.
vi.mock("./snowShelter", () => ({ useShelteredSnow: () => {}, shelterFromSnow: () => {} }));

const NOTICE = "The snowflakes stopped, because this window was running slowly.";
const SMOOTH = 16;
const SLOW = 60;
/** The first look starts after 6 s, the confirming one 3 s later; each takes 60 slow frames. */
const FIRST_LOOK = 6_000 + 61 * SLOW;
const STEP = FIRST_LOOK + 3_000 + 61 * SLOW;

const newYear: ModEntry = {
  name: "new-year",
  status: "approved",
  starter: true,
  permissions: [],
  problems: [],
};

describe("snow in a window that runs slowly, with its setting", () => {
  let root: Root;
  let container: HTMLDivElement;
  let frameMs: number;
  let focused: boolean;

  const snow = () => container.querySelector("[data-winter-snow]");
  const level = () => snow()?.getAttribute("data-winter-snow") ?? "still";
  const notice = () => container.querySelector("[role=status]")?.textContent;
  /** In short parts, so React starts the next look when the page would. */
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 100) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(Math.min(100, left));
      });
    }
  };
  const flipSwitch = () =>
    act(async () => {
      container.querySelector<HTMLElement>("[role=switch]")!.click();
    });
  const focus = (next: boolean) =>
    act(async () => {
      focused = next;
      window.dispatchEvent(new Event(next ? "focus" : "blur"));
    });

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers({ now: new Date(2026, 11, 25, 12) });
    frameMs = SMOOTH;
    focused = true;
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) =>
      window.setTimeout(() => run(performance.now()), frameMs),
    );
    vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    vi.spyOn(navigator, "hardwareConcurrency", "get").mockReturnValue(10);
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    localStorage.clear();
    useModsStore.setState({ scenes: { "new-year": "winter" } });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        <>
          <WinterSnow />
          <StarterMod
            mod={newYear}
            canWrite
            busy={false}
            onReview={() => {}}
            onDisable={() => {}}
          />
        </>,
      ),
    );
    await flipSwitch();
    expect(level()).toBe("full");
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useModsStore.setState({ scenes: {} });
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("steps down to light and then to still, each only when a second look agrees, and says so", async () => {
    frameMs = SLOW;
    await pass(FIRST_LOOK + 1_000);
    expect(level()).toBe("full");
    await pass(STEP - FIRST_LOOK);
    expect(level()).toBe("light");
    expect(notice()).toBe("");
    await pass(STEP + 1_000);
    expect(snow()).toBeNull();
    expect(notice()).toBe(NOTICE);
  });

  it("keeps full snow when the second look is smooth again", async () => {
    frameMs = SLOW;
    await pass(FIRST_LOOK + 500);
    frameMs = SMOOTH;
    await pass(STEP * 2);
    expect(level()).toBe("full");
    expect(notice()).toBe("");
  });

  it("does not count slow frames behind other windows, also when it goes there between two looks", async () => {
    frameMs = SLOW;
    await pass(FIRST_LOOK + 500);
    await focus(false);
    await pass(STEP * 4);
    expect(level()).toBe("full");
    expect(snow()?.hasAttribute("data-paused")).toBe(true);
    expect(notice()).toBe("");
    // Back in front it starts over: one slow look is not enough again.
    await focus(true);
    await pass(FIRST_LOOK + 500);
    expect(level()).toBe("full");
  });

  it("clears the notice when switched off, and tries full snow again when switched on", async () => {
    frameMs = SLOW;
    await pass(STEP * 2 + 1_000);
    expect(notice()).toBe(NOTICE);
    await flipSwitch();
    expect(notice()).toBe("");
    expect(snow()).toBeNull();
    await flipSwitch();
    expect(level()).toBe("full");
    expect(notice()).toBe("");
    // It measures again, too: a window that is still slow loses its snow once more.
    await pass(STEP * 2 + 1_000);
    expect(snow()).toBeNull();
    expect(notice()).toBe(NOTICE);
  });
});
