import { describe, expect, it } from "vite-plus/test";

import { ScreenViewingRegistry } from "./screenViewing.logic.ts";
import { ViewerPersonCheck } from "./viewerPersonCheck.ts";

const TOKEN = "view-1-aaaa";
const OTHER = "view-2-bbbb";
const PAGE = 7;

function rig() {
  const views = new ScreenViewingRegistry();
  const dialogs: Array<{
    reason: string;
    answer: (passed: boolean) => void;
    fail: () => void;
  }> = [];
  const check = new ViewerPersonCheck({
    holds: (owner, token) => views.holds(owner, token),
    ask: (reason) =>
      new Promise((resolve, reject) =>
        dialogs.push({ reason, answer: resolve, fail: () => reject(new Error("no dialog")) }),
      ),
  });
  const open = (token: string, machine = "env-home") => {
    const begun = views.holds(PAGE, token);
    views.begin(PAGE, token, machine);
    return check.passes(PAGE, token, "Home Mac", begun);
  };
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  const waits = (token: string) => check.waits(PAGE, token);
  return { views, dialogs, open, waits, turn };
}

describe("ViewerPersonCheck", () => {
  it("asks once for one view, by the machine's name, and again for the next view", async () => {
    const r = rig();
    const first = r.open(TOKEN);
    const same = r.open(TOKEN);
    await r.turn();
    expect(r.dialogs.map((dialog) => dialog.reason)).toEqual(['view the screen of "Home Mac"']);
    r.dialogs[0]!.answer(true);
    expect(await Promise.all([first, same])).toEqual([true, true]);
    // The page asks again for the view it holds: no second dialog.
    expect(await r.open(TOKEN)).toBe(true);
    expect(r.dialogs).toHaveLength(1);

    // View again, also under the same token, is a new view.
    r.views.end(PAGE, TOKEN);
    const again = r.open(TOKEN);
    await r.turn();
    expect(r.dialogs).toHaveLength(2);
    r.dialogs[1]!.answer(false);
    expect(await again).toBe(false);
  });

  it("a pass is worth nothing once the page left, even when it began the same view afresh", async () => {
    const r = rig();
    const left = r.open(TOKEN);
    await r.turn();
    r.views.dropViews(PAGE);
    const fresh = r.open(TOKEN);
    r.dialogs[0]!.answer(true);
    expect(await left).toBe(false);
    await r.turn();
    r.dialogs[1]!.answer(true);
    expect(await fresh).toBe(true);
  });

  it("shows one dialog at a time and none for a view that ended while it waited", async () => {
    const r = rig();
    const first = r.open(TOKEN);
    const waiting = r.open(OTHER, "env-office");
    await r.turn();
    expect(r.dialogs).toHaveLength(1);
    r.views.end(PAGE, OTHER);
    r.dialogs[0]!.answer(true);
    expect(await first).toBe(true);
    expect(await waiting).toBe(false);
    expect(r.dialogs).toHaveLength(1);
  });

  it("a dialog that fails opens nothing, and does not end a newer check of the same view", async () => {
    const r = rig();
    const left = r.open(TOKEN);
    await r.turn();
    r.views.dropViews(PAGE);
    const fresh = r.open(TOKEN);
    r.dialogs[0]!.fail();
    expect(await left).toBe(false);
    // The page's caller ends the view only when no newer check of it waits.
    expect(r.waits(TOKEN)).toBe(true);
    await r.turn();
    expect(r.dialogs).toHaveLength(2);
    r.dialogs[1]!.fail();
    expect(await fresh).toBe(false);
    expect(r.waits(TOKEN)).toBe(false);
  });
});
