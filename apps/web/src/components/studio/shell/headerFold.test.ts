// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { foldedHeaderPopovers } from "./headerFold";

/** A folded control that opens a popup in the body and focuses it, or does nothing. */
function header(opens: boolean) {
  document.body.innerHTML = `
    <div id="app">
      <header>
        <span class="sws-thread-head-fold" data-fold-label="Files" style="visibility: hidden">
          <button type="button">Files</button>
        </span>
        <button type="button" id="more">More</button>
      </header>
      <p id="prose">Text</p>
    </div>`;
  const more = document.querySelector<HTMLButtonElement>("#more")!;
  document.querySelector("header span button")!.addEventListener("click", () => {
    if (!opens) return;
    const popup = document.createElement("div");
    popup.id = "popup";
    popup.innerHTML = "<button type='button'>First</button>";
    document.body.append(popup);
    popup.querySelector("button")!.focus();
  });
  more.focus();
  foldedHeaderPopovers(document.querySelector("header"), more)[0]!.onSelect();
  return more;
}
/** Lets the observers run, then the frame in which focus returns. */
const settle = () => vi.advanceTimersByTimeAsync(40);
const tooltip = () => {
  const node = document.createElement("div");
  document.body.append(node);
  return node;
};

describe("focus after a folded control's popup closes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
  });
  afterEach(() => {
    // A press ends any watch a test left waiting.
    document.dispatchEvent(new Event("pointerdown"));
    vi.useRealTimers();
  });

  it("returns to the menu, even while a tooltip is still on the page", async () => {
    const more = header(true);
    tooltip();
    await settle();
    document.querySelector("#popup")!.remove();
    await settle();
    expect(document.activeElement).toBe(more);
  });

  it("stays where the person pressed when they dismiss the popup elsewhere", async () => {
    header(true);
    document.querySelector("#prose")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    document.querySelector("#popup")!.remove();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("is not taken by a later tooltip when the control opened nothing", async () => {
    const more = header(false);
    more.blur();
    const tip = tooltip();
    await settle();
    tip.remove();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });
});
