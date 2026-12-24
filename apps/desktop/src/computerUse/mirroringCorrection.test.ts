import type { ComputerUseAction } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { windowForCapture } from "./computerUseBundleIds.ts";
import { bridge, replay, sceneWindow } from "./computerUseJxaBridge.testing.ts";
import {
  actionSteps,
  ComputerUseInputError,
  findWindowForApplication,
  frontMirroringWindow,
  type InputStep,
  IPHONE_MIRRORING_BUNDLE_ID,
  MIRRORING_REPEAT_HOLD_MS,
  type MirroringScene,
  mirroringActionSteps,
  mirroringWindowAt,
  type ScreenArea,
} from "./computerUseSteps.ts";
import {
  dismissMirroringCorrection,
  MIRRORING_CORRECTION_BUDGET_MS,
  MIRRORING_CORRECTION_SETTLE_MS,
  MIRRORING_CORRECTION_TYPE_WAIT_MS,
  MIRRORING_SUGGESTION_CLOSED,
  MIRRORING_SUGGESTION_IN_THE_WAY,
  MIRRORING_TARGET_LOST,
  type MirroringCorrectionDeps,
  mirroringCorrectionBubbles,
  mirroringEscapeReplay,
  runPastMirroringCorrection,
} from "./mirroringCorrection.ts";

// As measured on macOS 27.3 after "hbdt" was typed into the phone: the bubble
// offering "Hobbit" is two small iPhone Mirroring windows in front of the phone's view.
const display = { width: 1512, height: 982 };
const fullDisplay = { x: 0, y: 0, width: 1512, height: 982 };
const screens = [{ frame: fullDisplay, visible: { x: 0, y: 34, width: 1512, height: 896 } }];
const phone = { x: 1169, y: 244, width: 340, height: 518 };
const chip = { x: 1204, y: 342, width: 65, height: 22 };
const halo = { x: 1196, y: 322, width: 81, height: 50 };
const chipCentre = { x: 1236.5, y: 353 };
const MIRRORING_PID = 1230;
const OTHER_BUNDLE = "com.example.other";

const mirrored = (area: ScreenArea, layer = 0) => ({
  owner: "iPhone Mirroring",
  layer,
  alpha: 1,
  mirroring: true,
  pid: MIRRORING_PID,
  bundleId: IPHONE_MIRRORING_BUNDLE_ID,
  ...area,
});
const others = (area: ScreenArea) => ({
  owner: "Notes",
  layer: 0,
  alpha: 1,
  mirroring: false,
  pid: 77,
  bundleId: OTHER_BUNDLE,
  ...area,
});
const dock = {
  owner: "Dock",
  layer: 20,
  alpha: 1,
  mirroring: false,
  pid: 66,
  bundleId: "com.apple.dock",
  systemOverlay: "dock" as const,
  ...fullDisplay,
};
const sceneOf = (
  windows: MirroringScene["windows"],
  frontmostBundleId: string | null = IPHONE_MIRRORING_BUNDLE_ID,
): MirroringScene => ({
  frontmostBundleId,
  screens,
  windowServerPid: 88,
  windows: [dock, ...windows, others({ x: 0, y: 34, width: 1512, height: 893 })],
});
const clear = sceneOf([mirrored(phone)]);
const bubbled = sceneOf([mirrored(chip), mirrored(halo), mirrored(phone)]);
const outside = { x: 5, y: 5 };
const onPhone = { x: 1339, y: 565 };

describe("the phone's view under a correction bubble", () => {
  it("is the front window, with or without the bubble", () => {
    expect(frontMirroringWindow(bubbled)).toEqual(phone);
    expect(frontMirroringWindow(clear)).toEqual(phone);
  });

  it("is at least 100 points on each side", () => {
    const view = (width: number, height: number) =>
      frontMirroringWindow(sceneOf([mirrored(chip), mirrored({ ...phone, width, height })]));
    expect(view(100, 100)).toEqual({ ...phone, width: 100, height: 100 });
    expect(view(99, 100)).toBeUndefined();
    expect(view(100, 99)).toBeUndefined();
  });

  it("gets the pointer for keys and typed text, never the bubble", () => {
    const actions: ReadonlyArray<ComputerUseAction> = [
      { kind: "key", keys: "cmd+1" },
      { kind: "type", text: "hi" },
    ];
    for (const action of actions) {
      const plan = mirroringActionSteps(action, display, { scene: bubbled, cursor: outside });
      // The phone's centre; the bubble's is (1236.5, 353).
      expect(plan?.steps[1]).toMatchObject({ type: "mouse", event: 5, x: 1339, y: 503 });
    }
  });

  it("plans a click on the bubble as one on iPhone Mirroring, so it is refused there", () => {
    expect(mirroringWindowAt(bubbled, chipCentre)).toEqual(chip);
    const click = { kind: "click", x: chipCentre.x, y: chipCentre.y } as const;
    expect(mirroringActionSteps(click, display, { scene: bubbled })?.point).toEqual(chipCentre);
  });
});

describe("the correction bubble's windows", () => {
  it("are iPhone Mirroring's small normal-layer windows over the phone's view", () => {
    expect(mirroringCorrectionBubbles(bubbled)).toEqual([mirrored(chip), mirrored(halo)]);
    expect(mirroringCorrectionBubbles(clear)).toEqual([]);
    // A longer suggestion is wider than 100 points and still under it in height.
    const long = { ...chip, width: 180 };
    expect(mirroringCorrectionBubbles(sceneOf([mirrored(long), mirrored(phone)]))).toEqual([
      mirrored(long),
    ]);
    const none: ReadonlyArray<MirroringScene["windows"]> = [
      // Beside the phone, not over it.
      [mirrored({ ...chip, x: 900 }), mirrored(phone)],
      // Another app's.
      [others(chip), mirrored(phone)],
      // Above the normal layer, as a menu is.
      [mirrored(chip, 101), mirrored(phone)],
      // See-through, or with no height.
      [{ ...mirrored(chip), alpha: 0 }, mirrored(phone)],
      [mirrored({ ...chip, height: 0 }), mirrored(phone)],
      // Behind the phone's view and showing beside it, not in front.
      [mirrored(phone), mirrored({ ...chip, x: 1150 })],
      // A second full-size window is not a bubble, and without the phone's view nothing is.
      [mirrored({ x: 1200, y: 300, width: 480, height: 320 }), mirrored(phone)],
      [mirrored(chip), mirrored(halo)],
    ];
    for (const windows of none) expect(mirroringCorrectionBubbles(sceneOf(windows))).toEqual([]);
  });

  it("are passed over when iPhone Mirroring is named, and only then", () => {
    const window = (owner: string, pid: number, bundleId: string, area: ScreenArea) =>
      sceneWindow(owner, pid, bundleId, area, { windowId: area.width });
    const named = (owner: string, pid: number, bundleId: string) => ({
      windows: [
        window(owner, pid, bundleId, chip),
        window(owner, pid, bundleId, halo),
        window(owner, pid, bundleId, phone),
      ],
    });
    const mirroring = named("iPhone Mirroring", MIRRORING_PID, IPHONE_MIRRORING_BUNDLE_ID);
    expect(findWindowForApplication(mirroring, "iPhone Mirroring")).toMatchObject(phone);
    expect(
      windowForCapture(mirroring, "iPhone Mirroring", IPHONE_MIRRORING_BUNDLE_ID),
    ).toMatchObject(phone);
    // Without the phone's view on screen the pick is what it was.
    const small = { windows: mirroring.windows.slice(0, 2) };
    expect(findWindowForApplication(small, "iPhone Mirroring")).toMatchObject(chip);
    // Another app's small window in front of its large one is still its topmost window.
    expect(findWindowForApplication(named("Notes", 77, OTHER_BUNDLE), "Notes")).toMatchObject(chip);
  });
});

describe("a key pressed on the phone", () => {
  it("holds the main key of a single chord, and leaves other apps' chords as they were", () => {
    const action = { kind: "key", keys: "cmd+3" } as const;
    const plan = mirroringActionSteps(action, display, { scene: clear, cursor: onPhone });
    expect(plan?.steps.slice(1).map((step) => (step.type === "key" ? step.keyCode : step))).toEqual(
      [55, 20, { type: "sleep", ms: MIRRORING_REPEAT_HOLD_MS }, 20, 55],
    );
    expect(actionSteps(action, display).every((step) => step.type === "key")).toBe(true);
  });
});

describe("the Escape that closes the bubble", () => {
  const PERSI_PID = 4242;
  const cg = (owner: string, pid: number, area: ScreenArea) => ({
    kCGWindowOwnerName: owner,
    kCGWindowOwnerPID: pid,
    kCGWindowNumber: pid * 1000 + area.width,
    kCGWindowLayer: 0,
    kCGWindowAlpha: 1,
    kCGWindowBounds: { X: area.x, Y: area.y, Width: area.width, Height: area.height },
  });
  const ours = (area: ScreenArea) => cg("iPhone Mirroring", MIRRORING_PID, area);
  const mirroringFront = { name: "iPhone Mirroring", pid: MIRRORING_PID };
  const post = (windows: ReadonlyArray<Record<string, unknown>>, front = mirroringFront) => {
    const mac = bridge({
      windows,
      front,
      bundles: {
        [MIRRORING_PID]: IPHONE_MIRRORING_BUNDLE_ID,
        77: OTHER_BUNDLE,
        [PERSI_PID]: "dev.example.persi",
      },
    });
    const { steps, options } = mirroringEscapeReplay(chip, PERSI_PID);
    let refusal: string | undefined;
    try {
      replay(mac, steps, options);
    } catch (error) {
      refusal = (error as Error).message;
    }
    return { posted: mac.posted, refusal };
  };

  it("is a plain Escape posted to iPhone Mirroring's process only", () => {
    const { steps } = mirroringEscapeReplay(chip, PERSI_PID);
    expect(steps).toEqual([
      { type: "key", keyCode: 53, down: true, flags: 0 },
      { type: "key", keyCode: 53, down: false, flags: 0 },
    ]);
    // Posted with CGEventPostToPid: an event posted to every app carries no pid here.
    expect(post([ours(chip), ours(halo), ours(phone)])).toEqual({
      posted: [
        { pid: MIRRORING_PID, keyCode: 53, down: true },
        { pid: MIRRORING_PID, keyCode: 53, down: false },
      ],
      refusal: undefined,
    });
    const hid = mirroringEscapeReplay(chip, PERSI_PID, "hid").steps;
    expect(hid.every((step) => step.type === "key" && step.source === "hid")).toBe(true);
  });

  it("is not posted once the bubble is gone, covered or moved, or another app is in front", () => {
    const refused: ReadonlyArray<[ReturnType<typeof post>, RegExp]> = [
      [post([ours(phone)]), /point-owner-changed: window-moved/],
      [post([ours({ ...chip, x: chip.x + 12 }), ours(phone)]), /point-owner-changed: window-moved/],
      [
        post([cg("Notes", 77, phone), ours(chip), ours(halo), ours(phone)]),
        /point-owner-changed: bundle-mismatch/,
      ],
      [
        post([ours(chip), ours(halo), ours(phone)], { name: "Notes", pid: 77 }),
        /not-frontmost-app: bundle-mismatch/,
      ],
      [
        post([ours(chip), ours(halo), ours(phone)], { name: "Persi", pid: PERSI_PID }),
        /forbidden-frontmost-pid/,
      ],
    ];
    for (const [result, why] of refused) {
      expect(result.refusal).toMatch(why);
      expect(result.posted).toEqual([]);
    }
  });
});

/**
 * A Mac for the closing logic: what each window read shows (the last entry
 * repeats) and how long a read takes, on a clock only reads, sleeps and
 * Escapes move.
 */
function fakeMac(options: {
  readonly shows: ReadonlyArray<MirroringScene | undefined>;
  readonly readMs?: number;
  readonly escape?: "closes" | "refused";
  readonly escapeMs?: number;
}) {
  const log: Array<string> = [];
  let clock = 0;
  let reads = 0;
  const at = <T>(values: ReadonlyArray<T>, index: number) =>
    values[Math.min(index, values.length - 1)];
  const deps: MirroringCorrectionDeps = {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    readScene: async () => {
      const index = reads++;
      clock += options.readMs ?? 75;
      log.push("read");
      return at(options.shows, index);
    },
    postEscape: async (bubble) => {
      log.push(`escape ${bubble.width}x${bubble.height}`);
      clock += options.escapeMs ?? 100;
      if (options.escape === "refused") throw new Error("point-owner-changed: window-moved");
    },
  };
  return { deps, log, now: () => clock };
}
const escapes = (log: ReadonlyArray<string>) => log.filter((entry) => entry.startsWith("escape"));

describe("closing a pending correction bubble", () => {
  it("posts one Escape after a read that shows it, slow or not, and reads again", async () => {
    // A busy Mac takes longer to read the windows once than a second Escape is allowed in all.
    for (const readMs of [75, 600, MIRRORING_CORRECTION_BUDGET_MS + 100]) {
      const mac = fakeMac({ shows: [bubbled, clear], readMs });
      expect(await dismissMirroringCorrection(bubbled, mac.deps)).toBe(clear);
      expect(mac.log).toEqual(["read", "escape 65x22", "read"]);
      // The bubble gets its time to close before the second read (an Escape takes 100 here).
      expect(mac.now()).toBe(2 * readMs + 100 + MIRRORING_CORRECTION_SETTLE_MS);
    }
  });

  it("posts nothing without a bubble on a readable read", async () => {
    const quiet: ReadonlyArray<[MirroringScene, Parameters<typeof fakeMac>[0], Array<string>]> = [
      // No bubble was seen: nothing is read either.
      [clear, { shows: [bubbled] }, []],
      // iPhone Mirroring is not frontmost.
      [sceneOf(bubbled.windows.slice(1, 4), OTHER_BUNDLE), { shows: [bubbled] }, []],
      // The check read cannot be made, or shows the bubble gone.
      [bubbled, { shows: [undefined] }, ["read"]],
      [bubbled, { shows: [clear] }, ["read"]],
    ];
    for (const [seen, options, log] of quiet) {
      const mac = fakeMac(options);
      await dismissMirroringCorrection(seen, mac.deps);
      expect(mac.log).toEqual(log);
    }
  });

  it("stops after two Escapes, a refused one or a slow one, and the action runs", async () => {
    const stays = fakeMac({ shows: [bubbled] });
    const left = await dismissMirroringCorrection(bubbled, stays.deps);
    expect(stays.log).toEqual(["read", "escape 65x22", "read", "escape 65x22", "read"]);
    const key = mirroringActionSteps({ kind: "key", keys: "cmd+1" }, display, {
      scene: left,
      cursor: outside,
    });
    expect(key?.steps[1]).toMatchObject({ type: "mouse", x: 1339, y: 503 });

    const refused = fakeMac({ shows: [bubbled], escape: "refused" });
    await dismissMirroringCorrection(bubbled, refused.deps);
    expect(refused.log).toEqual(["read", "escape 65x22", "read"]);

    const slow = fakeMac({ shows: [bubbled], escapeMs: 1_600 });
    await dismissMirroringCorrection(bubbled, slow.deps);
    expect(slow.log).toEqual(["read", "escape 65x22", "read"]);

    // The time for a second Escape runs from the first read that showed the bubble.
    const slowReads = fakeMac({ shows: [bubbled], readMs: 1_600 });
    await dismissMirroringCorrection(bubbled, slowReads.deps);
    expect(slowReads.log).toEqual(["read", "escape 65x22", "read"]);
    const steady = fakeMac({ shows: [bubbled], readMs: 900 });
    await dismissMirroringCorrection(bubbled, steady.deps);
    expect(steady.log).toEqual(["read", "escape 65x22", "read", "escape 65x22", "read"]);
  });
});

describe("an action on the phone around the bubble", () => {
  const posts = (step: InputStep) => step.type !== "sleep" && step.type !== "awaitFront";
  type Mac = ReturnType<typeof fakeMac>;
  const act = (action: ComputerUseAction, scene: MirroringScene, mac: Mac, cursor = onPhone) =>
    runPastMirroringCorrection(
      {
        scene,
        typed: action.kind === "type",
        planFrom: (windows) => mirroringActionSteps(action, display, { scene: windows, cursor }),
        run: async (plan) => {
          const sent = plan.steps.filter(posts);
          mac.log.push(...sent.map((step) => `${action.kind} ${step.type}`));
          return sent[0];
        },
        lost: () => new ComputerUseInputError("left the front"),
        covered: (closed) =>
          new ComputerUseInputError(
            closed ? MIRRORING_SUGGESTION_CLOSED : MIRRORING_SUGGESTION_IN_THE_WAY,
          ),
      },
      mac.deps,
    );

  it("closes a bubble that shows after the watch before the next action's events", async () => {
    // Nothing shows while the typing is watched: no Escape, and the watch ends.
    const typing = fakeMac({ shows: [clear] });
    expect(await act({ kind: "type", text: "hbdt" }, clear, typing)).toBeDefined();
    expect(typing.log.slice(0, 8)).toEqual(Array.from({ length: 8 }, () => "type key"));
    expect(escapes(typing.log)).toEqual([]);
    expect(typing.now()).toBeGreaterThanOrEqual(MIRRORING_CORRECTION_TYPE_WAIT_MS);
    expect(typing.now()).toBeLessThan(MIRRORING_CORRECTION_TYPE_WAIT_MS + 300);

    // It shows later: whatever comes next closes it first.
    const next: ReadonlyArray<ComputerUseAction> = [
      { kind: "key", keys: "cmd+1" },
      { kind: "type", text: "4207" },
      { kind: "click", x: 1339, y: 600 },
      { kind: "scroll", x: 1339, y: 600, direction: "down" },
    ];
    for (const action of next) {
      const mac = fakeMac({ shows: [bubbled, clear] });
      expect(await act(action, bubbled, mac)).toBeDefined();
      expect(mac.log.slice(0, 3)).toEqual(["read", "escape 65x22", "read"]);
      expect(mac.log[3]).toMatch(new RegExp(`^${action.kind} `));
      expect(escapes(mac.log)).toHaveLength(1);
    }
  });

  it("closes a bubble that shows while the typing is watched, and stops watching", async () => {
    const mac = fakeMac({ shows: [clear, clear, bubbled, bubbled, clear] });
    await act({ kind: "type", text: "hi" }, clear, mac);
    expect(mac.log.slice(4)).toEqual(["read", "read", "read", "read", "escape 65x22", "read"]);
    // The windows cannot be read, or iPhone Mirroring left the front: the watch ends at once.
    for (const shows of [[undefined], [sceneOf(bubbled.windows.slice(1, 4), OTHER_BUNDLE)]]) {
      const ended = fakeMac({ shows });
      await act({ kind: "type", text: "hi" }, clear, ended);
      expect(ended.log.slice(4)).toEqual(["read"]);
    }
  });

  it("runs from the windows as last read, also when the bubble will not close", async () => {
    // The phone's view moved while the bubble closed: the pointer goes where it is now.
    const moved = sceneOf([mirrored({ ...phone, x: 800 })]);
    const key = { kind: "key", keys: "cmd+1" } as const;
    const after = await act(key, bubbled, fakeMac({ shows: [bubbled, moved] }), outside);
    expect(after).toMatchObject({ type: "mouse", x: 970, y: 503 });

    const stays = fakeMac({ shows: [bubbled] });
    expect(await act(key, bubbled, stays, outside)).toMatchObject({ type: "mouse", x: 1339 });
    expect(stays.log.slice(0, 6)).toEqual([
      ...["read", "escape 65x22", "read", "escape 65x22", "read"],
      "key mouse",
    ]);
  });

  it("refuses an action whose target left while the bubble was closing", async () => {
    // Another app came to the front: the key must not take that app's usual steps.
    const mac = fakeMac({ shows: [sceneOf(bubbled.windows.slice(1, 4), OTHER_BUNDLE)] });
    await expect(act({ kind: "key", keys: "cmd+1" }, bubbled, mac)).rejects.toThrow(
      "left the front",
    );
    expect(mac.log).toEqual(["read"]);
    // The check script repeats a step refused with these words: nothing of it was sent.
    expect(MIRRORING_TARGET_LOST).toContain("app in front changed");
  });

  it("closes the bubble and refuses a click, scroll or drag aimed at it, with no tap", async () => {
    // Once the bubble closed, the same point is the phone under it: a button nobody aimed at.
    const inHalo = { x: halo.x + 2, y: halo.y + 2 };
    const aimed: ReadonlyArray<ComputerUseAction> = [
      { kind: "click", x: chipCentre.x, y: chipCentre.y },
      { kind: "click", ...inHalo },
      { kind: "scroll", x: chipCentre.x, y: chipCentre.y, direction: "down" },
      { kind: "drag", fromX: onPhone.x, fromY: onPhone.y, toX: chipCentre.x, toY: chipCentre.y },
      { kind: "drag", fromX: chipCentre.x, fromY: chipCentre.y, toX: onPhone.x, toY: onPhone.y },
    ];
    for (const action of aimed) {
      const mac = fakeMac({ shows: [bubbled, clear] });
      await expect(act(action, bubbled, mac)).rejects.toThrow(MIRRORING_SUGGESTION_CLOSED);
      expect(mac.log).toEqual(["read", "escape 65x22", "read"]);
    }
    const click = aimed[0]!;
    // It will not close, or the windows cannot be read again: still no tap, and it is not called closed.
    const stays = fakeMac({ shows: [bubbled] });
    await expect(act(click, bubbled, stays)).rejects.toThrow(MIRRORING_SUGGESTION_IN_THE_WAY);
    expect(stays.log).toEqual(["read", "escape 65x22", "read", "escape 65x22", "read"]);
    const unread = fakeMac({ shows: [undefined] });
    await expect(act(click, bubbled, unread)).rejects.toThrow(MIRRORING_SUGGESTION_IN_THE_WAY);
    expect(unread.log).toEqual(["read"]);
    // Another app is in front: no Escape can be posted, and the click is not sent either.
    const behind = fakeMac({ shows: [clear] });
    const notFront = sceneOf(bubbled.windows, OTHER_BUNDLE);
    await expect(act(click, notFront, behind)).rejects.toThrow(MIRRORING_SUGGESTION_IN_THE_WAY);
    expect(behind.log).toEqual([]);
    // A point on the phone beside the bubble is tapped once the bubble closed.
    const beside = fakeMac({ shows: [bubbled, clear] });
    const tap = { kind: "click", x: halo.x + halo.width + 1, y: chipCentre.y } as const;
    expect(await act(tap, bubbled, beside)).toBeDefined();
    expect(beside.log.slice(0, 4)).toEqual(["read", "escape 65x22", "read", "click mouse"]);
    for (const text of [MIRRORING_SUGGESTION_CLOSED, MIRRORING_SUGGESTION_IN_THE_WAY]) {
      expect(text).toContain("was not sent");
    }
  });

  it("posts nothing for an action that does not land on the phone or that is refused", async () => {
    const mac = fakeMac({ shows: [bubbled] });
    // A click on another app's window while the bubble is pending.
    expect(await act({ kind: "click", x: 300, y: 300 }, bubbled, mac)).toBeUndefined();
    await expect(act({ kind: "type", text: "日本" }, bubbled, mac)).rejects.toThrow(
      ComputerUseInputError,
    );
    expect(mac.log).toEqual([]);
  });
});
