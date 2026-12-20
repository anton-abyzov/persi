/**
 * macOS's spelling correction bubble over the iPhone Mirroring window.
 *
 * After text is typed into the phone, macOS sometimes offers its own
 * correction in a bubble: two small windows of the iPhone Mirroring process,
 * on the normal layer, in front of the phone's view. While it is pending and
 * more keys follow, typed text stops reaching the phone. Escape closes it and
 * leaves the typed text alone, but an Escape with no bubble on screen reaches
 * the phone, where it can clear a field. So an Escape is posted only right
 * after a window read made here that shows a bubble and came back fast, and
 * the replay checks again, in the process that posts it, that the bubble is
 * still there. A slow read, an unreadable one or one without a bubble posts
 * nothing.
 *
 * Only the window list is read: the bubble also shows when the phone has no
 * text field on screen.
 */
import {
  type InputStep,
  IPHONE_MIRRORING_BUNDLE_ID,
  mirroringBubbleWindows,
  type MirroringScene,
  type MirroringSceneWindow,
  type ReplayOptions,
  type ScreenArea,
} from "./computerUseSteps.ts";

/**
 * How the Escape that closes the bubble is delivered. "process" posts a plain
 * Escape (no HID source, no flags) to iPhone Mirroring's own process, so it
 * cannot reach another app. "hid" posts it from the HID state, as the keys
 * sent to the phone are. This constant is the only switch.
 */
export type MirroringEscapeDelivery = "process" | "hid";
export const MIRRORING_ESCAPE_DELIVERY: MirroringEscapeDelivery = "process";

/** Escapes posted for one bubble at most; an action goes on when it is still there. */
export const MIRRORING_CORRECTION_ATTEMPTS = 2;
/** How long the bubble gets to close after an Escape before the windows are read again. */
export const MIRRORING_CORRECTION_SETTLE_MS = 400;
/** Once closing a bubble has taken this long, no Escape is posted and no new check starts. */
export const MIRRORING_CORRECTION_BUDGET_MS = 1_500;
/**
 * A window read that took longer than this is too old to act on: a busy Mac
 * can take seconds to start the read, and the bubble may be gone by then.
 */
export const MIRRORING_CORRECTION_FRESH_READ_MS = 500;
/** Window reads one bubble gets at most: one before each Escape, one after the last, one spare. */
export const MIRRORING_CORRECTION_READS = 4;
/**
 * How long after typing the windows are watched for a bubble. It was seen 325
 * to 390 ms after the typing returned; the watch ends at the first one. One
 * that shows later is closed before the next action.
 */
export const MIRRORING_CORRECTION_TYPE_WAIT_MS = 800;
/** The pause between two window reads while watching. */
export const MIRRORING_CORRECTION_POLL_MS = 100;

const ESCAPE_KEY = 53;

/** The correction bubble's windows over the phone's view, front to back; none when it is not up. */
export function mirroringCorrectionBubbles(scene: MirroringScene): Array<MirroringSceneWindow> {
  return mirroringBubbleWindows(scene.windows, (window) => window.mirroring);
}

/** The bubble an Escape may close: its front window, only while iPhone Mirroring is frontmost. */
function pendingCorrection(scene: MirroringScene): MirroringSceneWindow | undefined {
  if (scene.frontmostBundleId !== IPHONE_MIRRORING_BUNDLE_ID) return undefined;
  return mirroringCorrectionBubbles(scene)[0];
}

/**
 * The replay that closes a bubble. Before any key is posted, the script
 * checks that iPhone Mirroring is frontmost and that the window at the
 * bubble's centre is still that bubble (iPhone Mirroring's, same bounds);
 * each key is posted only while iPhone Mirroring is frontmost.
 */
export function mirroringEscapeReplay(
  bubble: ScreenArea,
  forbidPid: number,
  delivery: MirroringEscapeDelivery = MIRRORING_ESCAPE_DELIVERY,
): { readonly steps: Array<InputStep>; readonly options: ReplayOptions } {
  const key = (down: boolean): InputStep => ({
    type: "key",
    keyCode: ESCAPE_KEY,
    down,
    flags: 0,
    ...(delivery === "hid" ? { source: "hid" as const } : {}),
  });
  const bounds = { x: bubble.x, y: bubble.y, width: bubble.width, height: bubble.height };
  return {
    steps: [key(true), key(false)],
    options: {
      forbidPid,
      expectedFrontmostBundleId: IPHONE_MIRRORING_BUNDLE_ID,
      expectedPointOwner: {
        x: bubble.x + bubble.width / 2,
        y: bubble.y + bubble.height / 2,
        bundleId: IPHONE_MIRRORING_BUNDLE_ID,
        bounds,
      },
    },
  };
}

/** What closing a bubble needs from the Mac, so the logic runs in tests without one. */
export interface MirroringCorrectionDeps {
  /** The windows as iPhone Mirroring needs them; undefined when they cannot be read. */
  readonly readScene: () => Promise<MirroringScene | undefined>;
  /** Posts the Escape of `mirroringEscapeReplay` for this bubble; rejects when it was refused. */
  readonly postEscape: (bubble: ScreenArea) => Promise<unknown>;
  readonly sleep: (ms: number) => Promise<unknown>;
  /** Milliseconds on any clock that only moves forward. */
  readonly now: () => number;
}

/**
 * Closes the correction bubble `scene` shows and gives the windows as last
 * read. The caller's read may be old, so it only starts the checks: every
 * Escape follows a read made here that shows the bubble with iPhone Mirroring
 * frontmost and took at most `MIRRORING_CORRECTION_FRESH_READ_MS`. A read that
 * fails or shows no bubble ends it, a slow one is made again, and a refused
 * Escape is the last. Never throws.
 */
export async function dismissMirroringCorrection(
  scene: MirroringScene,
  deps: MirroringCorrectionDeps,
): Promise<MirroringScene> {
  const started = deps.now();
  const spent = () => deps.now() - started >= MIRRORING_CORRECTION_BUDGET_MS;
  let current = scene;
  let fresh = false;
  let escapes = 0;
  for (let reads = 0; reads < MIRRORING_CORRECTION_READS; reads++) {
    const bubble = pendingCorrection(current);
    if (bubble === undefined) break;
    if (fresh) {
      if (escapes === MIRRORING_CORRECTION_ATTEMPTS || spent()) break;
      escapes++;
      const posted = await deps.postEscape(bubble).then(
        () => true,
        () => false,
      );
      if (posted) await deps.sleep(MIRRORING_CORRECTION_SETTLE_MS);
      else escapes = MIRRORING_CORRECTION_ATTEMPTS;
    } else if (spent()) break;
    const readAt = deps.now();
    const next = await deps.readScene().catch(() => undefined);
    if (next === undefined) break;
    current = next;
    fresh = deps.now() - readAt <= MIRRORING_CORRECTION_FRESH_READ_MS;
  }
  return current;
}

/**
 * Runs an action on iPhone Mirroring around the correction bubble. A pending
 * bubble is closed before any of the action's own events, and the plan is
 * then made again from the fresh windows. Nothing is posted for an action
 * that does not land there (`planFrom` gives undefined, and so does this) or
 * that `planFrom` refuses. After typing, a bubble that shows is closed before
 * the result is given.
 */
export async function runPastMirroringCorrection<Plan, Result>(
  action: {
    readonly scene: MirroringScene;
    /** Whether the action types text into the phone. */
    readonly typed: boolean;
    readonly planFrom: (scene: MirroringScene) => Plan | undefined;
    readonly run: (plan: Plan) => Promise<Result>;
  },
  deps: MirroringCorrectionDeps,
): Promise<Result | undefined> {
  const first = action.planFrom(action.scene);
  if (first === undefined) return undefined;
  const windows = await dismissMirroringCorrection(action.scene, deps);
  const plan = windows === action.scene ? first : action.planFrom(windows);
  if (plan === undefined) return undefined;
  const result = await action.run(plan);
  // The text is on the phone: nothing after it may turn the action into a failure.
  if (action.typed) await dismissMirroringCorrectionAfterTyping(deps).catch(() => undefined);
  return result;
}

/**
 * After text was typed into the phone: watches the windows for
 * `MIRRORING_CORRECTION_TYPE_WAIT_MS` and closes the first correction bubble
 * that shows. Ends early when the windows cannot be read or iPhone Mirroring
 * is no longer frontmost.
 */
export async function dismissMirroringCorrectionAfterTyping(
  deps: MirroringCorrectionDeps,
): Promise<void> {
  const started = deps.now();
  const reads = MIRRORING_CORRECTION_TYPE_WAIT_MS / MIRRORING_CORRECTION_POLL_MS + 1;
  for (let read = 0; read < reads; read++) {
    const scene = await deps.readScene().catch(() => undefined);
    if (scene === undefined || scene.frontmostBundleId !== IPHONE_MIRRORING_BUNDLE_ID) return;
    if (pendingCorrection(scene) !== undefined) {
      await dismissMirroringCorrection(scene, deps);
      return;
    }
    if (deps.now() - started >= MIRRORING_CORRECTION_TYPE_WAIT_MS) return;
    await deps.sleep(MIRRORING_CORRECTION_POLL_MS);
  }
}
