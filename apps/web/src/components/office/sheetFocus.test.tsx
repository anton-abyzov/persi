// @vitest-environment jsdom

/** The sheet keeps the keyboard after a menu or a tab action, so the next key still reaches it. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SheetView } from "./SheetView";
import { useMenuFocusReturn } from "./useMenuFocusReturn";

const SHEET = JSON.stringify({
  v: 1,
  kind: "sheet",
  title: "Costs",
  tabs: [
    { name: "Data", cells: { A1: "Tea", B1: 4, A2: "Cake", B2: 6 } },
    { name: "Summary", cells: { A1: "Total" } },
  ],
});

let root: Root;
let container: HTMLDivElement;
let saves: string[];
const find = (selector: string): HTMLElement => {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`No ${selector}`);
  return element;
};
/** Presses and releases the mouse on an element, moving focus as a browser does. */
const click = async (selector: string, button = 0) => {
  await act(async () => {
    const element = find(selector);
    const init = { bubbles: true, cancelable: true, button, detail: 1 };
    element.dispatchEvent(new PointerEvent("pointerdown", { ...init, pointerType: "mouse" }));
    if (element.dispatchEvent(new MouseEvent("mousedown", init))) {
      element.closest<HTMLElement>("button, input, [tabindex]")?.focus();
    }
    element.dispatchEvent(new PointerEvent("pointerup", { ...init, pointerType: "mouse" }));
    element.dispatchEvent(new MouseEvent("mouseup", init));
    element.dispatchEvent(new MouseEvent(button === 2 ? "contextmenu" : "click", init));
  });
};
/** Waits for a check to hold, letting React and the menu finish what they started. */
const until = (check: () => void) => act(async () => void (await vi.waitFor(check)));
/** Holds a menu's fade until it is released; jsdom has no animations of its own. */
const holdFade = (popup: HTMLElement) => {
  let resolve = () => {};
  const finished = new Promise<void>((done) => (resolve = done));
  popup.getAnimations = vi.fn(() => [{ finished }] as unknown as Animation[]);
  return { resolve };
};
const pick = async (item: string) => {
  await until(() => void find(item));
  await click(item);
  await until(() => expect(document.querySelector(item)).toBeNull());
};
const press = (element: Element, key: string) =>
  act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
const type = (name: string) =>
  act(async () => {
    const field = find("[data-sheet-tab-rename]");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, name);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
const rename = async (name: string, key: string) => {
  await act(async () => {
    find('[data-sheet-tab="Data"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  await type(name);
  await press(find("[data-sheet-tab-rename]"), key);
};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  saves = [];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <>
        <SheetView
          text={SHEET}
          mode="light"
          onSave={async (contents) => {
            saves.push(contents);
            return true;
          }}
        />
        <input data-chat-box />
      </>,
    ),
  );
  await click('[data-cell="B1"]');
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const focusIsInGrid = () =>
  find(".office-grid").closest('[tabindex="0"]') === document.activeElement;

describe("keyboard focus after a menu or a tab action", () => {
  it.each([
    ["fill", '[data-sheet-fill="accent"]'],
    ["borders", '[data-sheet-border="outline"]'],
    ["number", '[data-sheet-number="currency"]'],
  ])("returns to the sheet after the %s menu", async (tool, item) => {
    await click(`[data-sheet-tool="${tool}"]`);
    await pick(item);
    await until(() => expect(focusIsInGrid()).toBe(true));
  });

  it("returns to the sheet after the row menu", async () => {
    await click('[data-row-header="2"]', 2);
    await pick('[data-sheet-menu="rowAbove"]');
    await until(() => expect(focusIsInGrid()).toBe(true));
  });

  it("returns to the sheet after a tab is added or deleted", async () => {
    await click("[data-sheet-tab-add]");
    await until(() => expect(focusIsInGrid()).toBe(true));
    await click('[data-sheet-tab="Summary"]', 2);
    await pick('[data-sheet-tab-menu="delete"]');
    expect(document.querySelector('[data-sheet-tab="Summary"]')).toBeNull();
    await until(() => expect(focusIsInGrid()).toBe(true));
  });

  it("returns to the sheet after Enter renames a tab, and after Esc keeps its name", async () => {
    await rename("Dropped", "Escape");
    expect(document.querySelector('[data-sheet-tab="Data"]')).not.toBeNull();
    await until(() => expect(focusIsInGrid()).toBe(true));
    expect(saves).toEqual([]);
    await rename("Costs", "Enter");
    expect(document.querySelector('[data-sheet-tab="Costs"]')).not.toBeNull();
    await until(() => expect(focusIsInGrid()).toBe(true));
    expect(saves).toHaveLength(1);
  });
});

describe("focus the sheet leaves alone", () => {
  it("stays on the button when Esc closes its menu", async () => {
    const button = find('[data-sheet-tool="fill"]');
    button.focus();
    await click('[data-sheet-tool="fill"]');
    await until(() => void find('[data-sheet-fill="accent"]'));
    await press(document.activeElement!, "Escape");
    await until(() => expect(document.querySelector('[data-sheet-fill="accent"]')).toBeNull());
    await until(() => expect(document.activeElement).toBe(button));
  });

  it("stays in a menu opened while the picked one fades out", async () => {
    await click('[data-sheet-tool="fill"]');
    await until(() => void find('[data-sheet-fill="accent"]'));
    const popup = find('[data-sheet-fill="accent"]').closest<HTMLElement>('[role="menu"]')!;
    const fade = holdFade(popup);
    await click('[data-sheet-fill="accent"]');
    await until(() => expect(popup.getAnimations).toHaveBeenCalled());
    await click('[data-sheet-tool="borders"]');
    await until(() =>
      expect(document.activeElement?.closest('[role="menu"]')).toBe(
        find('[data-sheet-border="outline"]').closest('[role="menu"]'),
      ),
    );
    await act(async () => fade.resolve());
    await until(() => expect(popup.isConnected).toBe(false));
    expect(focusIsInGrid()).toBe(false);
    expect(document.querySelector('[data-sheet-border="outline"]')).not.toBeNull();
  });

  it("stays where a click put it after Enter was refused and the name was then fixed", async () => {
    await rename("Summary", "Enter");
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await type("Costs");
    await click("[data-chat-box]");
    expect(document.querySelector('[data-sheet-tab="Costs"]')).not.toBeNull();
    expect(document.activeElement).toBe(find("[data-chat-box]"));
  });
});

describe("the menu's close reports", () => {
  // Browsers report one closing twice when the pointer rests on the picked row; jsdom does not.
  it("counts a pick once, through a second report, and never an Esc", async () => {
    const onPicked = vi.fn();
    let menu: ReturnType<typeof useMenuFocusReturn> | null = null;
    const Probe = () => {
      menu = useMenuFocusReturn(onPicked);
      return null;
    };
    await act(async () => root.render(<Probe />));
    const report = (open: boolean, reason: string) => menu!.onOpenChange(open, { reason });
    report(true, "trigger-press");
    menu!.onOpenChangeComplete(true);
    report(false, "item-press");
    report(false, "trigger-hover");
    menu!.onOpenChangeComplete(false);
    expect(onPicked).toHaveBeenCalledTimes(1);
    report(true, "trigger-press");
    report(false, "escape-key");
    menu!.onOpenChangeComplete(false);
    report(false, "item-press");
    report(true, "trigger-press");
    report(false, "escape-key");
    menu!.onOpenChangeComplete(false);
    expect(onPicked).toHaveBeenCalledTimes(1);
  });
});
