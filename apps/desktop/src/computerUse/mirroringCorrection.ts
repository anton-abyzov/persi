/**
 * macOS's spelling correction bubble over the iPhone Mirroring window.
 *
 * After text is typed into the phone, macOS sometimes offers its own
 * correction in a bubble: two small windows of the iPhone Mirroring process,
 * on the normal layer, in front of the phone's view. While it is pending and
 * more keys follow, typed text stops reaching the phone. Escape closes it and
 * leaves the typed text alone, but an Escape with no bubble on screen reaches
 * the phone, where it can clear a field. So an Escape is posted only right
 * after a window read made here that shows a bubble, and the replay checks
 * again, in the process that posts it, that the bubble is still there. An
 * unreadable read or one without a bubble posts nothing.
 *
 * Only the window list is read: the bubble also shows when the phone has no
 * text field on screen.
 */
import {
  type DisplayPoint,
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
/**
 * Once a bubble has been up this long since a read made here first showed it,
 * no further Escape is posted. The first Escape never waits on it: a busy Mac
 * can take longer than this to read the windows once.
 */
export const MIRRORING_CORRECTION_BUDGET_MS = 1_500;
/**
 * How long after typing the windows are watched for a bubble. It was seen 325
 * to 390 ms after the typing returned; the watch ends at the first one. One
 * that shows later is closed before the next action.
 */
export const MIRRORING_CORRECTION_TYPE_WAIT_MS = 800;
/** The pause between two window reads while watching. */
export const MIRRORING_CORRECTION_POLL_MS = 100;

/**
 * The refusal for an action that stopped landing on iPhone Mirroring while a
 * bubble closed. The check script (`scripts/computer-use`) repeats a step that
 * was refused with "app in front changed", as nothing of it was sent.
 */
export const MIRRORING_TARGET_LOST =
  "The app in front changed, or iPhone Mirroring's window moved, while a spelling suggestion over it was being closed, so the action was not sent and nothing reached another app. Take a screenshot, bring iPhone Mirroring to the front with computer_open and try again.";

/**
 * The refusals for a click, scroll or drag aimed at the bubble itself. Once the
 * bubble closed, the same point would be a tap on whatever the phone shows
 * under it, which nobody aimed at.
 */
export const MIRRORING_SUGGESTION_CLOSED =
  "The Mac's spelling suggestion was over iPhone Mirroring at that point. It has been closed and the action was not sent, so nothing on the phone under it was touched. Take a screenshot and look again before acting there.";
export const MIRRORING_SUGGESTION_IN_THE_WAY =
  "The Mac's spelling suggestion is over iPhone Mirroring at that point and is still showing, so the action was not sent and nothing on the phone was touched. Bring iPhone Mirroring to the front with computer_open, take a screenshot and look again.";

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
 * read. The caller's read only starts the checks: every Escape follows a read
 * made here that shows the bubble with iPhone Mirroring frontmost. How long
 * the first such read took does not matter, because the replay checks the
 * bubble again in the process that posts; the time allowed for a second
 * Escape runs from when that read came back. A read that fails or shows no
 * bubble ends it, and a refused Escape is the last. Never throws.
 */
export async function dismissMirroringCorrection(
  scene: MirroringScene,
  deps: MirroringCorrectionDeps,
): Promise<MirroringScene> {
  let sighted: number | undefined;
  let current = scene;
  let escapes = 0;
  // Each pass reads the windows, so it ends: every pass but the last posts an Escape.
  while (pendingCorrection(current) !== undefined) {
    const next = await deps.readScene().catch(() => undefined);
    if (next === undefined) break;
    current = next;
    const bubble = pendingCorrection(current);
    if (bubble === undefined || escapes === MIRRORING_CORRECTION_ATTEMPTS) break;
    sighted ??= deps.now();
    if (deps.now() - sighted >= MIRRORING_CORRECTION_BUDGET_MS) break;
    const posted = await deps.postEscape(bubble).then(
      () => true,
      () => false,
    );
    escapes = posted ? escapes + 1 : MIRRORING_CORRECTION_ATTEMPTS;
    if (posted) await deps.sleep(MIRRORING_CORRECTION_SETTLE_MS);
  }
  return current;
}

/** Where a planned action acts on screen: a click's or scroll's point, a drag's two ends. */
export interface MirroringAim {
  readonly point?: DisplayPoint | undefined;
  readonly dropPoint?: DisplayPoint | undefined;
}

const holds = (area: ScreenArea, point: DisplayPoint) =>
  point.x >= area.x &&
  point.x < area.x + area.width &&
  point.y >= area.y &&
  point.y < area.y + area.height;

/**
 * Runs an action on iPhone Mirroring around the correction bubble. A pending
 * bubble is closed before any of the action's own events, and the plan is
 * then made again from the fresh windows. Nothing is posted for an action
 * that does not land there (`planFrom` gives undefined, and so does this) or
 * that `planFrom` refuses. One that landed there and no longer does once the
 * windows were read again is refused with `lost`: it was on its way to the
 * phone and must not take another app's steps. One aimed at the bubble itself
 * (its point, or a drag's drop point, inside a bubble window of the scene it
 * started from) is refused with `covered` once the bubble was asked to close,
 * and nothing of it is posted. After typing, a bubble that shows is closed
 * before the result is given.
 */
export async function runPastMirroringCorrection<Plan extends MirroringAim, Result>(
  action: {
    readonly scene: MirroringScene;
    /** Whether the action types text into the phone. */
    readonly typed: boolean;
    readonly planFrom: (scene: MirroringScene) => Plan | undefined;
    readonly run: (plan: Plan) => Promise<Result>;
    /** The refusal for an action that stopped landing on iPhone Mirroring meanwhile. */
    readonly lost: () => Error;
    /** The refusal for an action aimed at the bubble; `closed` when no bubble shows any more. */
    readonly covered: (closed: boolean) => Error;
  },
  deps: MirroringCorrectionDeps,
): Promise<Result | undefined> {
  const first = action.planFrom(action.scene);
  if (first === undefined) return undefined;
  const bubbles = mirroringCorrectionBubbles(action.scene);
  const aimedAtBubble = [first.point, first.dropPoint].some(
    (point) => point !== undefined && bubbles.some((bubble) => holds(bubble, point)),
  );
  const windows = await dismissMirroringCorrection(action.scene, deps);
  if (aimedAtBubble) throw action.covered(mirroringCorrectionBubbles(windows).length === 0);
  const plan = windows === action.scene ? first : action.planFrom(windows);
  if (plan === undefined) throw action.lost();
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
