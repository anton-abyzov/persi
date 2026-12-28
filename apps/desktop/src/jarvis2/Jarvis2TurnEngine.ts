/**
 * From-scratch Jarvis 2 desktop turn engine.
 *
 * - Single-flight turn execution with per-turn AbortController: pressing Stop or triggering a
 *   takeover aborts in-flight planner calls and never lets a stopped turn revive or interleave.
 * - Owned control-gate leases (`acquireLease`): a leftover turn from a stopped session can never
 *   release a newer session's lock.
 * - 0 ms instant Mac app-open / stop routing before any vision model round-trip (honoring the
 *   selected `textParser` and `speakReplies` config).
 * - Hybrid single-shot capture + AX + ephemeral unfamiliar-app visual layout orientation cache.
 * - Mid-turn screen-change guard: re-checks the active screen fingerprint before every planned
 *   action, verifies target app after switches, treats null fingerprint as changed, and uses
 *   `cancelTurn` (keeping the HUD and takeover monitor active) on `cancelled_screen_changed`.
 * - Deterministic safety gate using the REAL OS foreground app + AX element under pointer +
 *   screenshot-to-display coordinate conversion; stops batch on the first failed step.
 * - Bounded multi-step look-act-look loop (step, wall-time and repeated-plan budgets); every
 *   step re-captures, re-plans and reclassifies, and approvals never carry between steps.
 */
import { persiDestinationById } from "@specweave-studio/shared/jarvis2/persiKnowledge";
import type {
  Jarvis2ActionTiming,
  Jarvis2TextParserId,
  Jarvis2TurnTimingRecord,
} from "@specweave-studio/shared/jarvis2/protocol";
import {
  JARVIS2_INSTANT_REPEAT_WINDOW_MS,
  JARVIS2_LOOP_MAX_IDENTICAL_PLANS,
  JARVIS2_LOOP_MAX_STEPS,
  JARVIS2_LOOP_MAX_WALL_MS,
  JARVIS2_PROPOSED_ACTION_FIELDS,
  Jarvis2LayoutCache,
  classifyJarvis2Action,
  formatJarvis2ApprovalSummary,
  isJarvis2LocalNetworkOpenUrl,
  jarvis2GestureEndpoints,
  parseInstantMacCommand,
  type Jarvis2ActionSafetyContext,
  type Jarvis2InstantCommand,
  type Jarvis2LayoutOrientation,
  type Jarvis2NativeElementInfo,
  type Jarvis2ProposedAction,
  type Jarvis2SafetyVerdict,
  type Jarvis2StepHistoryEntry,
  type Jarvis2TakeoverReason,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import type {
  Jarvis2ExecutionReceipt,
  Jarvis2PlatformAdapter,
  Jarvis2ScreenFingerprint,
  Jarvis2ScreenLook,
} from "./Jarvis2HelperPipe.ts";
import type { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";

export interface Jarvis2ControlLease {
  readonly requester: "legacy" | "jarvis2";
  /** `mayBeHeld`: input the session may have left down (`[]` when unknown), or null. */
  release(mayBeHeld?: readonly string[] | null): void;
}

export interface Jarvis2ControlLock {
  acquire(requester: "legacy" | "jarvis2"): boolean;
  release(requester: "legacy" | "jarvis2"): void;
  acquireLease?(requester: "legacy" | "jarvis2"): Jarvis2ControlLease | null;
  readonly currentOwner: "none" | "legacy" | "jarvis2";
}

export class Jarvis2EngineLock implements Jarvis2ControlLock {
  private owner: "none" | "legacy" | "jarvis2" = "none";
  private generation = 0;

  acquire(requester: "legacy" | "jarvis2"): boolean {
    if (this.owner !== "none" && this.owner !== requester) return false;
    this.owner = requester;
    this.generation++;
    return true;
  }

  release(requester: "legacy" | "jarvis2"): void {
    if (this.owner === requester) {
      this.owner = "none";
      this.generation++;
    }
  }

  acquireLease(requester: "legacy" | "jarvis2"): Jarvis2ControlLease | null {
    if (this.owner !== "none") return null;
    this.owner = requester;
    const token = ++this.generation;
    let released = false;
    return {
      requester,
      release: () => {
        if (released) return;
        released = true;
        if (this.owner === requester && this.generation === token) {
          this.owner = "none";
          this.generation++;
        }
      },
    };
  }

  get currentOwner(): "none" | "legacy" | "jarvis2" {
    return this.owner;
  }
}

/**
 * A partial "stop" halts the running turn at once but ends the session only when the final
 * transcript is a stop too, or when no final arrives within this grace, so "stop, I meant X" can
 * still run X in the same session.
 */
export const JARVIS2_PARTIAL_STOP_GRACE_MS = 2_000;

/** Schedules `run` after `ms`; returns a function that cancels it. */
export type Jarvis2SetTimer = (run: () => void, ms: number) => () => void;

const defaultSetTimer: Jarvis2SetTimer = (run, ms) => {
  // @effect-diagnostics-next-line globalTimers:off -- The turn engine is plain Promise code with no Effect runtime; tests inject `setTimer`.
  const timer = setTimeout(run, ms);
  (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
};

function sameElement(
  a: Jarvis2NativeElementInfo | null,
  b: Jarvis2NativeElementInfo | null,
): boolean {
  // Nothing read on either side proves nothing: an unreadable target never counts as unchanged.
  if (a === null || b === null) return false;
  const norm = (v: string | null | undefined) => (v ?? "").trim();
  return (
    norm(a?.ownerBundleId) === norm(b?.ownerBundleId) &&
    norm(a?.ownerAppName) === norm(b?.ownerAppName) &&
    norm(a?.role) === norm(b?.role) &&
    norm(a?.title) === norm(b?.title)
  );
}

export interface Jarvis2PhysicalApprovalResult {
  readonly approved: boolean;
  readonly method: "physical_click" | "voice" | "timeout" | "cancelled";
}

export interface Jarvis2TurnPlan {
  readonly replyText: string;
  readonly actions: readonly Jarvis2ProposedAction[];
  readonly discoveredLayout?: Jarvis2LayoutOrientation | undefined;
  readonly planError?: string | undefined;
  /** `false` asks for another look-act-look step; absent (legacy) or `true` ends the turn. */
  readonly done?: boolean | undefined;
  readonly progressNote?: string | undefined;
}

export type Jarvis2LoopBudgetReason = "max_steps" | "wall_time" | "repeated_plan";

export interface Jarvis2LoopBudget {
  readonly maxSteps?: number;
  readonly maxWallMs?: number;
  readonly maxIdenticalPlans?: number;
}

export interface Jarvis2StepProgress {
  readonly step: number;
  readonly maxSteps: number;
  readonly actionCount: number;
  readonly final: boolean;
  readonly note: string;
}

export interface Jarvis2PlanRequestInput {
  readonly transcript: string;
  readonly look: Jarvis2ScreenLook;
  readonly cachedLayout: Jarvis2LayoutOrientation | null;
  readonly signal: AbortSignal;
  /** 1-based loop step; prior steps' concise history (no screenshots). */
  readonly stepIndex: number;
  readonly stepHistory: readonly Jarvis2StepHistoryEntry[];
}

/**
 * Ids are ignored so a planner that renumbers the same actions still counts as repeating. Every
 * other schema field counts, so plans that differ only in a drag end, a polyline, a URL, a path
 * or a Persi destination are different plans.
 */
export function jarvis2PlanSignature(plan: Jarvis2TurnPlan): string {
  return JSON.stringify(
    plan.actions.map((a) =>
      JARVIS2_PROPOSED_ACTION_FIELDS.filter((field) => field !== "id").map(
        (field) => a[field] ?? null,
      ),
    ),
  );
}

export interface Jarvis2TurnOutcome {
  readonly status:
    | "completed_instant"
    | "completed_planned"
    | "ignored"
    | "busy"
    | "halted_takeover"
    | "blocked_lock"
    | "denied_approval"
    | "action_failed"
    | "planner_error"
    | "cancelled_screen_changed"
    | "budget_exhausted";
  readonly executedActionIds: readonly string[];
  readonly usedLayoutCache: boolean;
  readonly replyText: string;
  readonly takeoverReason?: Jarvis2TakeoverReason;
  readonly budgetReason?: Jarvis2LoopBudgetReason;
  /** Planner steps run when the turn used more than one step or stopped on a budget. */
  readonly stepsRun?: number;
  readonly timingMs: {
    readonly captureMs: number;
    readonly plannerMs: number;
    readonly totalMs: number;
  };
}

/** A turn's timing record before the server stamps `v` and `atMs` and sanitizes it. */
export type Jarvis2TurnTimingDraft = Omit<Jarvis2TurnTimingRecord, "v" | "atMs">;

type MutableActionTiming = { -readonly [K in keyof Jarvis2ActionTiming]: Jarvis2ActionTiming[K] };

function baseScreenHashOf(hash: string | undefined): string {
  if (!hash) return "";
  return hash.split("-")[0] ?? "";
}

function hasUnexpectedScreenChange(
  baseline: {
    readonly bundleId: string;
    readonly windowTitle: string;
    readonly fullHash: string;
    readonly baseHash: string;
  },
  current: Jarvis2ScreenFingerprint,
): boolean {
  if (
    baseline.bundleId !== "" &&
    baseline.bundleId !== "unknown" &&
    current.bundleId !== "" &&
    current.bundleId !== baseline.bundleId
  ) {
    return true;
  }
  if (
    baseline.windowTitle !== "" &&
    current.windowTitle !== "" &&
    current.windowTitle !== baseline.windowTitle
  ) {
    return true;
  }
  const currentBase = baseScreenHashOf(current.screenHash);
  if (baseline.baseHash !== "" && currentBase !== "" && currentBase !== baseline.baseHash) {
    return true;
  }
  // If both hashes contain an extended visual digest (`base-img`), compare them directly too.
  if (
    baseline.fullHash.includes("-") &&
    current.screenHash.includes("-") &&
    baseline.fullHash !== current.screenHash
  ) {
    return true;
  }
  return false;
}

function matchesExpectedApp(
  expectedApp: string,
  actualAppName: string,
  actualBundleId: string,
): boolean {
  const expected = expectedApp.trim().toLowerCase();
  if (!expected) return true;
  const app = actualAppName.trim().toLowerCase();
  const bundle = actualBundleId.trim().toLowerCase();
  if (app === expected || app.includes(expected) || expected.includes(app)) return true;
  if (bundle.includes(expected.replace(/\s+/g, ""))) return true;
  return false;
}

export function scaleClickActionToDisplayPoints(
  action: Jarvis2ProposedAction,
  look: Pick<
    Jarvis2ScreenLook,
    | "viewportWidth"
    | "viewportHeight"
    | "displayOriginX"
    | "displayOriginY"
    | "imageWidth"
    | "imageHeight"
  >,
): Jarvis2ProposedAction {
  if (action.kind !== "click" || action.x === undefined || action.y === undefined) {
    return action;
  }
  const originX = look.displayOriginX ?? 0;
  const originY = look.displayOriginY ?? 0;
  const hasScale =
    look.imageWidth !== undefined &&
    look.imageHeight !== undefined &&
    look.imageWidth > 0 &&
    look.imageHeight > 0 &&
    look.viewportWidth > 0 &&
    look.viewportHeight > 0;
  if (!hasScale) {
    return {
      ...action,
      x: originX + action.x,
      y: originY + action.y,
    };
  }
  const scaledX = originX + (action.x * look.viewportWidth) / look.imageWidth!;
  const scaledY = originY + (action.y * look.viewportHeight) / look.imageHeight!;
  return {
    ...action,
    x: Math.round(scaledX * 10) / 10,
    y: Math.round(scaledY * 10) / 10,
  };
}

/**
 * Gesture coordinates arrive in screenshot pixels like click; move_pointer and drag share the
 * click conversion, and draw converts every point of its polyline.
 */
export function scaleGestureActionToDisplayPoints(
  action: Jarvis2ProposedAction,
  look: Parameters<typeof scaleClickActionToDisplayPoints>[1],
): Jarvis2ProposedAction {
  if (action.kind !== "move_pointer" && action.kind !== "drag" && action.kind !== "draw") {
    return action;
  }
  const point = (x: number, y: number) => {
    const scaled = scaleClickActionToDisplayPoints({ id: action.id, kind: "click", x, y }, look);
    return { x: scaled.x!, y: scaled.y! };
  };
  if (action.kind === "draw") {
    return action.points === undefined
      ? action
      : { ...action, points: action.points.map((p) => point(p.x, p.y)) };
  }
  const start = action.x !== undefined && action.y !== undefined ? point(action.x, action.y) : null;
  const end =
    action.kind === "drag" && action.toX !== undefined && action.toY !== undefined
      ? point(action.toX, action.toY)
      : null;
  return {
    ...action,
    ...(start !== null ? { x: start.x, y: start.y } : {}),
    ...(end !== null ? { toX: end.x, toY: end.y } : {}),
  };
}

export class Jarvis2TurnEngine {
  private readonly adapter: Jarvis2PlatformAdapter;
  private readonly voice: Jarvis2VoiceCoordinator;
  private readonly lock: Jarvis2ControlLock;
  private readonly sessionOwnedLock: boolean;
  private readonly textParser: Jarvis2TextParserId;
  private readonly speakReplies: boolean;
  private readonly layoutCache: Jarvis2LayoutCache;
  private readonly nowMs: () => number;
  private readonly homeDirectory: string | undefined;
  private readonly onSessionStop:
    | ((reason: Jarvis2TakeoverReason) => Promise<void> | void)
    | undefined;
  private readonly requestPlan: (input: Jarvis2PlanRequestInput) => Promise<Jarvis2TurnPlan>;
  private readonly loopMaxSteps: number;
  private readonly loopMaxWallMs: number;
  private readonly loopMaxIdenticalPlans: number;
  private readonly onStepProgress: ((progress: Jarvis2StepProgress) => void) | undefined;
  private readonly onTurnTimings: ((record: Jarvis2TurnTimingDraft) => void) | undefined;
  private turnSeq = 0;
  private readonly awaitPhysicalApproval: (
    action: Jarvis2ProposedAction,
    reason: string,
    signal: AbortSignal,
    summary?: string,
  ) => Promise<Jarvis2PhysicalApprovalResult>;
  private readonly navigatePersi:
    | ((destinationId: string, signal: AbortSignal) => Promise<Jarvis2ExecutionReceipt>)
    | undefined;

  private activeTurnController: AbortController | null = null;
  /** Settles when the active turn's `finally` has run (its lease and controller released). */
  private activeTurnSettled: Promise<void> | null = null;
  /** The last instant step that ran as harmless_immediate; the only thing "repeat that" repeats. */
  private lastInstantStep: {
    readonly action: Jarvis2ProposedAction;
    readonly atMs: number;
  } | null = null;
  private sessionHalted = false;
  private haltedReason: Jarvis2TakeoverReason | null = null;
  private readonly stopGraceMs: number;
  private readonly setTimer: Jarvis2SetTimer;
  /** A partial "stop" halted the turn; the session ends unless the final is "stop, I meant X". */
  private pendingStop: { readonly cancelTimer: () => void } | null = null;

  constructor(options: {
    readonly adapter: Jarvis2PlatformAdapter;
    readonly voice: Jarvis2VoiceCoordinator;
    readonly lock: Jarvis2ControlLock;
    /** When true, the caller owns the session lease on `lock` and the engine never releases it. */
    readonly sessionOwnedLock?: boolean;
    readonly textParser?: Jarvis2TextParserId;
    readonly speakReplies?: boolean;
    readonly layoutCache?: Jarvis2LayoutCache;
    readonly nowMs: () => number;
    /** The user's home folder, for open_path; without it every open_path is blocked. */
    readonly homeDirectory?: string;
    readonly onSessionStop?: (reason: Jarvis2TakeoverReason) => Promise<void> | void;
    readonly requestPlan: (input: Jarvis2PlanRequestInput) => Promise<Jarvis2TurnPlan>;
    readonly loopBudget?: Jarvis2LoopBudget;
    readonly onStepProgress?: (progress: Jarvis2StepProgress) => void;
    /** Content-free stage durations of each turn that was not ignored (never throws back). */
    readonly onTurnTimings?: (record: Jarvis2TurnTimingDraft) => void;
    /** How long a partial "stop" waits for its final transcript before it ends the session. */
    readonly stopGraceMs?: number;
    readonly setTimer?: Jarvis2SetTimer;
    readonly awaitPhysicalApproval: (
      action: Jarvis2ProposedAction,
      reason: string,
      signal: AbortSignal,
      summary?: string,
    ) => Promise<Jarvis2PhysicalApprovalResult>;
    /**
     * Opens an allowlisted Persi page by destination id (never a path) and reveals the main
     * window. Nothing is clicked or typed inside Persi. Called only after the action passed
     * `classifyJarvis2Action` and the turn was re-checked for stop, takeover and cancellation.
     */
    readonly navigatePersi?: (
      destinationId: string,
      signal: AbortSignal,
    ) => Promise<Jarvis2ExecutionReceipt>;
  }) {
    this.adapter = options.adapter;
    this.voice = options.voice;
    this.lock = options.lock;
    this.sessionOwnedLock = options.sessionOwnedLock ?? false;
    this.textParser = options.textParser ?? "instant-deterministic";
    this.speakReplies = options.speakReplies ?? true;
    this.layoutCache = options.layoutCache ?? new Jarvis2LayoutCache();
    this.nowMs = options.nowMs;
    this.homeDirectory = options.homeDirectory;
    this.onSessionStop = options.onSessionStop;
    this.onTurnTimings = options.onTurnTimings;
    this.requestPlan = options.requestPlan;
    this.awaitPhysicalApproval = options.awaitPhysicalApproval;
    this.navigatePersi = options.navigatePersi;
    this.loopMaxSteps = Math.max(1, options.loopBudget?.maxSteps ?? JARVIS2_LOOP_MAX_STEPS);
    this.loopMaxWallMs = Math.max(1, options.loopBudget?.maxWallMs ?? JARVIS2_LOOP_MAX_WALL_MS);
    this.loopMaxIdenticalPlans = Math.max(
      2,
      options.loopBudget?.maxIdenticalPlans ?? JARVIS2_LOOP_MAX_IDENTICAL_PLANS,
    );
    this.onStepProgress = options.onStepProgress;
    this.stopGraceMs = Math.max(0, options.stopGraceMs ?? JARVIS2_PARTIAL_STOP_GRACE_MS);
    this.setTimer = options.setTimer ?? defaultSetTimer;
  }

  /** The clock for stage timings only: read only when someone records them. */
  private stamp(): number {
    return this.onTurnTimings === undefined ? 0 : this.nowMs();
  }

  get isStopped(): boolean {
    return this.sessionHalted;
  }

  private async maybeSpeak(text: string, signal?: AbortSignal): Promise<void> {
    if (!this.speakReplies || text.trim().length === 0 || signal?.aborted || this.sessionHalted) {
      return;
    }
    await this.voice.speakReply(text, signal);
  }

  async triggerTakeover(reason: Jarvis2TakeoverReason): Promise<void> {
    this.pendingStop?.cancelTimer();
    this.pendingStop = null;
    this.sessionHalted = true;
    this.haltedReason = reason;
    const ctrl = this.activeTurnController;
    this.activeTurnController = null;
    ctrl?.abort(reason);
    try {
      await this.adapter.haltExecution();
    } catch {
      // Best-effort native halt.
    }
    try {
      await this.voice.handleTakeover(reason);
    } catch {
      // Best-effort voice stop.
    }
    try {
      await this.onSessionStop?.(reason);
    } catch {
      // ignore
    }
  }

  /**
   * "find Persi" reports where the installed app is; "open Persi" launches or brings it forward.
   * Either way the turn ends here: no screen is read and nothing is clicked, typed or pressed
   * inside Persi, so its own windows and approval controls stay out of reach.
   */
  private async handleInstalledPersi(
    kind: "find_persi" | "open_persi",
    signal: AbortSignal,
    startMs: number,
  ): Promise<Jarvis2TurnOutcome> {
    const step = kind === "find_persi" ? this.adapter.locatePersi : this.adapter.openPersi;
    const receipt: Jarvis2ExecutionReceipt =
      step === undefined
        ? { ok: false, detail: "persi_lookup_unavailable" }
        : await step().catch((error: unknown) => ({
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
          }));
    if (signal.aborted || this.sessionHalted) {
      return {
        status: "halted_takeover",
        executedActionIds: [],
        usedLayoutCache: false,
        replyText: "",
        takeoverReason: this.haltedReason ?? "stop_button",
        timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
      };
    }
    const reply = describeInstalledPersi(kind, receipt);
    await this.maybeSpeak(reply, signal);
    const actionId = kind === "find_persi" ? "instant-find-persi" : "instant-open-persi";
    return {
      status: receipt.ok ? "completed_instant" : "action_failed",
      executedActionIds: receipt.ok && kind === "open_persi" ? [actionId] : [],
      usedLayoutCache: false,
      replyText: reply,
      timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
    };
  }

  /**
   * Runs one navigate_persi step that already passed the safety gate. Re-checks stop, takeover
   * and cancellation right before the dispatch and again after it returns.
   */
  private async dispatchPersiNavigation(
    action: Jarvis2ProposedAction,
    signal: AbortSignal,
  ): Promise<Jarvis2ExecutionReceipt | "halted"> {
    const destination = persiDestinationById(action.destination);
    if (destination === null) return { ok: false, detail: "persi_destination_not_allowed" };
    if (this.navigatePersi === undefined) {
      return { ok: false, detail: "persi_navigation_unavailable" };
    }
    if (signal.aborted || this.sessionHalted) return "halted";
    const receipt = await this.navigatePersi(destination.id, signal).catch(
      (error: unknown): Jarvis2ExecutionReceipt => ({
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      }),
    );
    if (signal.aborted || this.sessionHalted) return "halted";
    return receipt;
  }

  async handleUtterance(
    rawTranscript: string,
    options?: { readonly isPartial?: boolean; readonly speechMs?: number },
  ): Promise<Jarvis2TurnOutcome> {
    const actionTimings: MutableActionTiming[] = [];
    const turnId = `t${(++this.turnSeq).toString(36)}-${Math.round(this.stamp()).toString(36)}`;
    const outcome = await this.runUtterance(rawTranscript, options, actionTimings);
    if (outcome.status !== "ignored" && this.onTurnTimings !== undefined) {
      try {
        this.onTurnTimings({
          turnId,
          status: outcome.status,
          captureMs: outcome.timingMs.captureMs,
          plannerMs: outcome.timingMs.plannerMs,
          totalMs: outcome.timingMs.totalMs,
          speechMs: options?.speechMs ?? null,
          actions: actionTimings,
        });
      } catch {
        // Timings are best-effort and never change a turn.
      }
    }
    return outcome;
  }

  private async runUtterance(
    rawTranscript: string,
    options: { readonly isPartial?: boolean } | undefined,
    actionTimings: MutableActionTiming[],
  ): Promise<Jarvis2TurnOutcome> {
    const startMs = this.nowMs();
    const isPartial = options?.isPartial ?? false;
    const instant = parseInstantMacCommand(rawTranscript, {
      isPartial,
      turnActive: this.activeTurnController !== null,
    });

    if (instant.kind === "ignore_filler") {
      return {
        status: "ignored",
        executedActionIds: [],
        usedLayoutCache: false,
        replyText: "",
        timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
      };
    }

    // A final transcript after a partial "stop": only "stop, I meant X" keeps the session.
    // Anything else, including a plain stop, ends it now.
    if (!isPartial && this.pendingStop !== null && !this.sessionHalted) {
      this.pendingStop.cancelTimer();
      this.pendingStop = null;
      if (instant.kind !== "stop_and_correct") {
        await this.triggerTakeover("stop_button");
        return {
          status: "halted_takeover",
          executedActionIds: [],
          usedLayoutCache: false,
          replyText: "Stopped.",
          takeoverReason: "stop_button",
          timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
        };
      }
    }

    if (instant.kind === "stop" && isPartial && !this.sessionHalted) {
      // A partial stop only arrives while a turn runs: halt that turn now, end the session later.
      await this.haltTurnForPartialStop();
      return {
        status: "halted_takeover",
        executedActionIds: [],
        usedLayoutCache: false,
        replyText: "Stopping.",
        takeoverReason: "stop_button",
        timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
      };
    }

    if (instant.kind === "stop") {
      await this.triggerTakeover("stop_button");
      return {
        status: "halted_takeover",
        executedActionIds: [],
        usedLayoutCache: false,
        replyText: "Stopped.",
        takeoverReason: "stop_button",
        timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
      };
    }

    if (this.sessionHalted) {
      return {
        status: "halted_takeover",
        executedActionIds: [],
        usedLayoutCache: false,
        replyText: "Session is stopped.",
        takeoverReason: this.haltedReason ?? "stop_button",
        timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
      };
    }

    if (instant.kind === "stop_and_correct") {
      // Stop what is running without ending the session, then take the correction as a new
      // request: it is parsed and classified from scratch like any other utterance.
      this.lastInstantStep = null;
      await this.cancelActiveTurnForCorrection();
      if (this.sessionHalted) {
        return {
          status: "halted_takeover",
          executedActionIds: [],
          usedLayoutCache: false,
          replyText: "Session is stopped.",
          takeoverReason: this.haltedReason ?? "stop_button",
          timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
        };
      }
      // Same turn record: the correction keeps this utterance's speech time and is timed once.
      return await this.runUtterance(instant.correction, { isPartial: false }, actionTimings);
    }

    if (this.activeTurnController !== null) {
      return {
        status: "busy",
        executedActionIds: [],
        usedLayoutCache: false,
        replyText: "Another Persi Jarvis turn is already running.",
        timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
      };
    }

    let turnLease: Jarvis2ControlLease | null = null;
    let legacyLockAcquired = false;
    if (this.sessionOwnedLock) {
      if (this.lock.currentOwner !== "jarvis2") {
        return {
          status: "blocked_lock",
          executedActionIds: [],
          usedLayoutCache: false,
          replyText: "Another Jarvis session holds control.",
          timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
        };
      }
    } else if (this.lock.acquireLease !== undefined) {
      turnLease = this.lock.acquireLease("jarvis2");
      if (turnLease === null) {
        return {
          status: "blocked_lock",
          executedActionIds: [],
          usedLayoutCache: false,
          replyText: "Another Jarvis session holds control.",
          timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
        };
      }
    } else {
      if (!this.lock.acquire("jarvis2")) {
        return {
          status: "blocked_lock",
          executedActionIds: [],
          usedLayoutCache: false,
          replyText: "Another Jarvis session holds control.",
          timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
        };
      }
      legacyLockAcquired = true;
    }

    const turnController = new AbortController();
    this.activeTurnController = turnController;
    let markTurnSettled: () => void = () => {};
    const turnSettled = new Promise<void>((resolve) => {
      markTurnSettled = resolve;
    });
    this.activeTurnSettled = turnSettled;
    const isAborted = () => turnController.signal.aborted || this.sessionHalted;

    const haltedOutcome = (
      executedActionIds: readonly string[],
      usedLayoutCache: boolean,
      captureMs: number,
      plannerMs: number,
    ): Jarvis2TurnOutcome => ({
      status: "halted_takeover",
      executedActionIds,
      usedLayoutCache,
      replyText: "",
      takeoverReason: this.haltedReason ?? "stop_button",
      timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
    });

    try {
      if (
        (instant.kind === "find_persi" || instant.kind === "open_persi") &&
        this.textParser !== "planner-direct"
      ) {
        return await this.handleInstalledPersi(instant.kind, turnController.signal, startMs);
      }
      if (instant.kind === "navigate_persi" && this.textParser !== "planner-direct") {
        const navAction: Jarvis2ProposedAction = {
          id: `instant-navigate-${instant.destination}`,
          kind: "navigate_persi",
          destination: instant.destination,
        };
        const navVerdict = classifyJarvis2Action(navAction);
        if (navVerdict.decision !== "harmless_immediate") {
          return {
            status: "denied_approval",
            executedActionIds: [],
            usedLayoutCache: false,
            replyText: navVerdict.reason,
            timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
          };
        }
        const navigated = await this.dispatchPersiNavigation(navAction, turnController.signal);
        if (navigated === "halted") return haltedOutcome([], false, 0, 0);
        const title = persiDestinationById(instant.destination)?.title ?? "Persi";
        const reply = navigated.ok
          ? `Opened ${title} in Persi.`
          : `Could not open ${title} in Persi: ${navigated.detail}`;
        await this.maybeSpeak(reply, turnController.signal);
        return {
          status: navigated.ok ? "completed_instant" : "action_failed",
          executedActionIds: navigated.ok ? [navAction.id] : [],
          usedLayoutCache: false,
          replyText: reply,
          timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
        };
      }
      if (instant.kind === "open_app" && this.textParser !== "planner-direct") {
        const instantClassifyStart = this.stamp();
        const instantVerdict = classifyJarvis2Action({
          id: `instant-open-${instant.canonicalApp}`,
          kind: "open_app",
          targetApp: instant.canonicalApp,
        });
        this.lastInstantStep = null;
        const instantTiming: MutableActionTiming = {
          id: "instant-open",
          kind: "open_app",
          decision: instantVerdict.decision,
          ok: false,
          classifyMs: this.stamp() - instantClassifyStart,
          executeMs: 0,
        };
        actionTimings.push(instantTiming);
        if (instantVerdict.decision === "blocked") {
          return {
            status: "denied_approval",
            executedActionIds: [],
            usedLayoutCache: false,
            replyText: instantVerdict.reason,
            timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
          };
        }
        if (instantVerdict.decision === "confirm_physical_click") {
          const openAction: Jarvis2ProposedAction = {
            id: `instant-open-${instant.canonicalApp}`,
            kind: "open_app",
            targetApp: instant.canonicalApp,
          };
          const decision = await this.awaitPhysicalApproval(
            openAction,
            instantVerdict.reason,
            turnController.signal,
            formatJarvis2ApprovalSummary(openAction),
          );
          if (isAborted()) return haltedOutcome([], false, 0, 0);
          if (!decision.approved || decision.method !== "physical_click") {
            return {
              status: "denied_approval",
              executedActionIds: [],
              usedLayoutCache: false,
              replyText: "Action paused; physical click approval was not granted.",
              timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
            };
          }
        }
        const openStart = this.stamp();
        const opened = await this.adapter.openApp(instant.canonicalApp);
        instantTiming.executeMs = this.stamp() - openStart;
        instantTiming.ok = opened.ok;
        if (isAborted()) return haltedOutcome([], false, 0, 0);
        if (opened.ok && instantVerdict.decision === "harmless_immediate") {
          this.lastInstantStep = {
            action: {
              id: `instant-open-${instant.canonicalApp}`,
              kind: "open_app",
              targetApp: instant.canonicalApp,
            },
            atMs: this.nowMs(),
          };
        }
        const reply = opened.ok
          ? `Opened ${instant.canonicalApp}.`
          : `Could not open ${instant.canonicalApp}: ${opened.detail}`;
        await this.maybeSpeak(reply, turnController.signal);
        return {
          status: opened.ok ? "completed_instant" : "action_failed",
          executedActionIds: opened.ok ? [`instant-open-${instant.canonicalApp}`] : [],
          usedLayoutCache: false,
          replyText: reply,
          timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
        };
      }

      if (
        (instant.kind === "instant_action" || instant.kind === "repeat_last") &&
        this.textParser !== "planner-direct"
      ) {
        return await this.runInstantStep(instant, turnController.signal, isAborted, startMs);
      }

      // "repeat that" never repeats planner steps: a planner turn forgets the last instant step.
      this.lastInstantStep = null;

      const transcriptForPlanner =
        instant.kind === "needs_planner" ? instant.transcript : rawTranscript.trim();

      // Bounded look-act-look loop. Every step captures a fresh look, asks the planner again and
      // reclassifies each returned action; nothing (approvals, baselines, switched-app
      // expectations) carries over between steps. A plan without `done` is a single step.
      const executedActionIds: string[] = [];
      const stepHistory: Jarvis2StepHistoryEntry[] = [];
      let usedLayoutCache = false;
      let captureMs = 0;
      let plannerMs = 0;
      let previousPlanSignature: string | null = null;
      let identicalPlanStreak = 0;

      const budgetOutcome = async (
        reason: Jarvis2LoopBudgetReason,
        stepsRun: number,
      ): Promise<Jarvis2TurnOutcome> => {
        const msg =
          reason === "max_steps"
            ? `Stopped after ${stepsRun} steps; the task may not be finished.`
            : reason === "wall_time"
              ? "Stopped because the task ran out of time; it may not be finished."
              : "Stopped because the plan kept repeating without progress.";
        await this.maybeSpeak(msg, turnController.signal);
        if (isAborted()) {
          return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
        }
        return {
          status: "budget_exhausted",
          executedActionIds,
          usedLayoutCache,
          replyText: msg,
          budgetReason: reason,
          stepsRun,
          timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
        };
      };

      let stepsRun = 0;
      // Checked before each capture, plan and action, and after every awaited helper or planner
      // call: a result that arrives after Stop, takeover or the deadline is dropped.
      const stopIfNeeded = async (): Promise<Jarvis2TurnOutcome | null> => {
        if (isAborted()) {
          return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
        }
        if (this.nowMs() - startMs >= this.loopMaxWallMs) {
          return await budgetOutcome("wall_time", stepsRun);
        }
        return null;
      };

      for (let step = 1; ; step++) {
        if (step > this.loopMaxSteps) {
          return await budgetOutcome("max_steps", stepsRun);
        }
        const beforeCapture = await stopIfNeeded();
        if (beforeCapture !== null) return beforeCapture;

        const captureStart = this.nowMs();
        const look = await this.adapter.captureLook(true);
        captureMs += this.nowMs() - captureStart;

        const afterCapture = await stopIfNeeded();
        if (afterCapture !== null) return afterCapture;

        const cachedLayout =
          look.layoutOrientation ??
          this.layoutCache.get(
            look.bundleId,
            look.windowTitle,
            look.viewportWidth,
            look.viewportHeight,
            this.nowMs(),
          );
        if (cachedLayout !== null) usedLayoutCache = true;

        const plannerStart = this.nowMs();
        let plan: Jarvis2TurnPlan;
        try {
          plan = await this.requestPlan({
            transcript: transcriptForPlanner,
            look,
            cachedLayout,
            signal: turnController.signal,
            stepIndex: step,
            stepHistory: [...stepHistory],
          });
        } catch (err) {
          if (isAborted()) {
            return haltedOutcome(
              executedActionIds,
              usedLayoutCache,
              captureMs,
              plannerMs + (this.nowMs() - plannerStart),
            );
          }
          throw err;
        }
        plannerMs += this.nowMs() - plannerStart;
        stepsRun = step;

        const afterPlan = await stopIfNeeded();
        if (afterPlan !== null) return afterPlan;

        if (
          plan.planError !== undefined &&
          plan.planError.length > 0 &&
          plan.actions.length === 0
        ) {
          const errReply = plan.replyText || plan.planError;
          await this.maybeSpeak(errReply, turnController.signal);
          if (isAborted()) {
            return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
          }
          return {
            status: "planner_error",
            executedActionIds,
            usedLayoutCache,
            replyText: errReply,
            timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
          };
        }

        const planSignature = jarvis2PlanSignature(plan);
        identicalPlanStreak = planSignature === previousPlanSignature ? identicalPlanStreak + 1 : 1;
        previousPlanSignature = planSignature;
        if (identicalPlanStreak >= this.loopMaxIdenticalPlans) {
          return await budgetOutcome("repeated_plan", stepsRun);
        }

        const isFinalStep = plan.done !== false;
        this.onStepProgress?.({
          step,
          maxSteps: this.loopMaxSteps,
          actionCount: plan.actions.length,
          final: isFinalStep,
          note: plan.progressNote ?? "",
        });

        if (plan.discoveredLayout !== undefined) {
          this.layoutCache.put(plan.discoveredLayout, this.nowMs());
        }

        let baseline = {
          bundleId: look.bundleId,
          appName: look.appName,
          windowTitle: look.windowTitle,
          fullHash: look.screenHash ?? "",
          baseHash: baseScreenHashOf(look.screenHash),
        };
        let expectedSwitchedApp: string | null = null;
        // open_url and open_path bring an unseen app or page forward, so they end the step: the
        // rest of it was planned against the old screenshot and never runs on the new screen.
        let endedStepAfterOpen = false;
        const stepRecord: Jarvis2StepHistoryEntry["actions"][number][] = [];

        const cancelForScreenChange = async (msg: string): Promise<Jarvis2TurnOutcome> => {
          if (this.adapter.cancelTurn !== undefined) {
            await this.adapter.cancelTurn();
          }
          if (!isAborted()) {
            await this.maybeSpeak(msg, turnController.signal);
          }
          return {
            status: "cancelled_screen_changed",
            executedActionIds,
            usedLayoutCache,
            replyText: msg,
            timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
          };
        };

        for (const [actionIndex, rawAction] of plan.actions.entries()) {
          const beforeAction = await stopIfNeeded();
          if (beforeAction !== null) return beforeAction;

          const action = scaleGestureActionToDisplayPoints(
            scaleClickActionToDisplayPoints(rawAction, look),
            look,
          );

          // Screen-change cancellation invariant: unless the previous action intentionally switched
          // to `expectedSwitchedApp`, abort immediately if the foreground screen changed or became
          // unreadable.
          if (this.adapter.screenFingerprint !== undefined) {
            const current = await this.adapter.screenFingerprint();
            const afterFingerprint = await stopIfNeeded();
            if (afterFingerprint !== null) return afterFingerprint;
            if (current === null) {
              return await cancelForScreenChange(
                "Cancelled remaining actions because screen state could not be verified.",
              );
            }
            if (expectedSwitchedApp !== null) {
              if (!matchesExpectedApp(expectedSwitchedApp, current.appName, current.bundleId)) {
                return await cancelForScreenChange(
                  `Cancelled remaining actions because foreground app (${current.appName}) did not match ${expectedSwitchedApp}.`,
                );
              }
              baseline = {
                bundleId: current.bundleId,
                appName: current.appName,
                windowTitle: current.windowTitle,
                fullHash: current.screenHash,
                baseHash: baseScreenHashOf(current.screenHash),
              };
              expectedSwitchedApp = null;
            } else if (hasUnexpectedScreenChange(baseline, current)) {
              return await cancelForScreenChange(
                "Cancelled remaining actions because the screen changed.",
              );
            }
          }

          let elementUnderPointerChecked = false;
          let elementInfo: Jarvis2NativeElementInfo | null = null;
          if (
            action.kind === "click" &&
            action.x !== undefined &&
            action.y !== undefined &&
            this.adapter.elementAtPoint !== undefined
          ) {
            elementUnderPointerChecked = true;
            elementInfo = await this.adapter.elementAtPoint(action.x, action.y);
            const afterElement = await stopIfNeeded();
            if (afterElement !== null) return afterElement;
          }

          // A scroll lands on whatever window is under the pointer, which need not be the
          // frontmost app: classify it with the app that owns the element under the pointer.
          // A helper error leaves only the frontmost app, as in the instant path.
          if (action.kind === "scroll" && this.adapter.elementUnderPointer !== undefined) {
            elementUnderPointerChecked = true;
            elementInfo = await this.adapter.elementUnderPointer().catch(() => null);
            const afterPointer = await stopIfNeeded();
            if (afterPointer !== null) return afterPointer;
          }

          // A gesture is checked like a click at its start, and again where it ends.
          let gestureEndChecked = false;
          let gestureEndInfo: Jarvis2NativeElementInfo | null = null;
          const gestureEndpoints = jarvis2GestureEndpoints(action);
          if (gestureEndpoints !== null && this.adapter.elementAtPoint !== undefined) {
            elementUnderPointerChecked = true;
            elementInfo = await this.adapter.elementAtPoint(
              gestureEndpoints.start.x,
              gestureEndpoints.start.y,
            );
            const afterGestureStart = await stopIfNeeded();
            if (afterGestureStart !== null) return afterGestureStart;
            if (gestureEndpoints.end !== null) {
              gestureEndChecked = true;
              gestureEndInfo = await this.adapter.elementAtPoint(
                gestureEndpoints.end.x,
                gestureEndpoints.end.y,
              );
              const afterGestureEnd = await stopIfNeeded();
              if (afterGestureEnd !== null) return afterGestureEnd;
            }
          }

          const safetyContext: Jarvis2ActionSafetyContext = {
            frontmostApp: baseline.appName,
            frontmostBundleId: baseline.bundleId,
            ...(elementUnderPointerChecked ? { elementUnderPointerChecked: true } : {}),
            ...(elementInfo?.role ? { elementUnderPointerRole: elementInfo.role } : {}),
            ...(elementInfo?.title ? { elementUnderPointerTitle: elementInfo.title } : {}),
            ...(elementInfo?.ownerAppName
              ? { elementUnderPointerOwnerApp: elementInfo.ownerAppName }
              : {}),
            ...(elementInfo?.ownerBundleId
              ? { elementUnderPointerOwnerBundleId: elementInfo.ownerBundleId }
              : {}),
            ...(gestureEndChecked ? { gestureEndChecked: true } : {}),
            ...(gestureEndInfo?.role ? { gestureEndRole: gestureEndInfo.role } : {}),
            ...(gestureEndInfo?.title ? { gestureEndTitle: gestureEndInfo.title } : {}),
            ...(gestureEndInfo?.ownerAppName
              ? { gestureEndOwnerApp: gestureEndInfo.ownerAppName }
              : {}),
            ...(gestureEndInfo?.ownerBundleId
              ? { gestureEndOwnerBundleId: gestureEndInfo.ownerBundleId }
              : {}),
            ...(this.homeDirectory !== undefined ? { homeDirectory: this.homeDirectory } : {}),
          };

          const classifyStart = this.stamp();
          const verdict = classifyJarvis2Action(action, safetyContext);
          const stepTiming: MutableActionTiming = {
            id: action.id,
            kind: action.kind,
            decision: verdict.decision,
            ok: false,
            classifyMs: this.stamp() - classifyStart,
            executeMs: 0,
          };
          actionTimings.push(stepTiming);
          if (verdict.decision === "blocked") {
            return {
              status: "denied_approval",
              executedActionIds,
              usedLayoutCache,
              replyText: verdict.reason,
              timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
            };
          }

          if (verdict.decision === "confirm_physical_click") {
            // A physical-click approval covers only this one action in this one step.
            const approvalSummary = formatJarvis2ApprovalSummary(action, safetyContext);
            const decision = await this.awaitPhysicalApproval(
              action,
              verdict.reason,
              turnController.signal,
              approvalSummary,
            );
            if (isAborted()) {
              return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
            }
            // Strict invariant: voice-only approval is never accepted for irreversible steps.
            if (!decision.approved || decision.method !== "physical_click") {
              return {
                status: "denied_approval",
                executedActionIds,
                usedLayoutCache,
                replyText: "Action paused; physical click approval was not granted.",
                timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
              };
            }
            // Re-verify the target window did not change while waiting for physical-click approval.
            if (this.adapter.screenFingerprint !== undefined) {
              const afterApproval = await this.adapter.screenFingerprint();
              if (isAborted()) {
                return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
              }
              if (afterApproval === null || hasUnexpectedScreenChange(baseline, afterApproval)) {
                return await cancelForScreenChange(
                  "Cancelled approved action because the screen changed.",
                );
              }
            }
            // The window can stay the same while what is under the point changes: the approved
            // click or stroke must still land on the element it was classified with.
            if (
              (action.kind === "click" ||
                action.kind === "move_pointer" ||
                action.kind === "drag" ||
                action.kind === "draw") &&
              this.adapter.elementAtPoint !== undefined
            ) {
              const start =
                action.kind === "click"
                  ? action.x !== undefined && action.y !== undefined
                    ? { x: action.x, y: action.y }
                    : null
                  : (gestureEndpoints?.start ?? null);
              const end = action.kind === "click" ? null : (gestureEndpoints?.end ?? null);
              if (start !== null) {
                const startNow = await this.adapter.elementAtPoint(start.x, start.y);
                if (isAborted()) {
                  return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
                }
                if (!sameElement(elementInfo, startNow)) {
                  return await cancelForScreenChange(
                    `Cancelled approved ${action.kind} because the element under it changed.`,
                  );
                }
              }
              if (end !== null) {
                const endNow = await this.adapter.elementAtPoint(end.x, end.y);
                if (isAborted()) {
                  return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
                }
                if (!sameElement(gestureEndInfo, endNow)) {
                  return await cancelForScreenChange(
                    `Cancelled approved ${action.kind} because the element where it ends changed.`,
                  );
                }
              }
            }
            // The user may have moved the pointer to the approval panel: the scroll lands under
            // it, so it must still be over the app it was classified with.
            if (action.kind === "scroll") {
              const moved = await this.pointerMovedSinceClassified(elementInfo, baseline);
              if (isAborted()) {
                return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
              }
              if (moved !== null) return await cancelForScreenChange(moved);
            }
          }

          const beforeDispatch = await stopIfNeeded();
          if (beforeDispatch !== null) return beforeDispatch;

          // Moving within Persi ends the turn: once Persi is in front nothing else runs, so no
          // later step can click, type or scroll in Persi's windows.
          if (action.kind === "navigate_persi") {
            const navigateStart = this.stamp();
            const navigated = await this.dispatchPersiNavigation(action, turnController.signal);
            stepTiming.executeMs = this.stamp() - navigateStart;
            stepTiming.ok = navigated !== "halted" && navigated.ok;
            if (navigated === "halted") {
              return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
            }
            if (!navigated.ok) {
              const failMsg = `Stopped because navigate_persi failed: ${navigated.detail}`;
              await this.maybeSpeak(failMsg, turnController.signal);
              return {
                status: "action_failed",
                executedActionIds,
                usedLayoutCache,
                replyText: failMsg,
                timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
              };
            }
            executedActionIds.push(action.id);
            await this.maybeSpeak(plan.replyText, turnController.signal);
            if (isAborted()) {
              return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
            }
            return {
              status: "completed_planned",
              executedActionIds,
              usedLayoutCache,
              replyText: plan.replyText,
              timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
            };
          }

          const executeStart = this.stamp();
          const receipt = await this.dispatchApprovedAware(action, verdict.decision);
          stepTiming.executeMs = this.stamp() - executeStart;
          stepTiming.ok = receipt.ok;
          if (isAborted()) {
            return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
          }
          if (!receipt.ok) {
            const failMsg = `Stopped because ${action.kind} failed: ${receipt.detail}`;
            await this.maybeSpeak(failMsg, turnController.signal);
            return {
              status: "action_failed",
              executedActionIds,
              usedLayoutCache,
              replyText: failMsg,
              timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
            };
          }
          executedActionIds.push(action.id);
          stepRecord.push({
            kind: action.kind,
            ...(action.label !== undefined ? { label: action.label } : {}),
            ...(action.targetApp !== undefined ? { targetApp: action.targetApp } : {}),
            outcome: receipt.detail.trim().length > 0 ? receipt.detail.slice(0, 120) : "ok",
          });
          const afterDispatch = await stopIfNeeded();
          if (afterDispatch !== null) return afterDispatch;
          if ((action.kind === "open_app" || action.kind === "focus_app") && action.targetApp) {
            expectedSwitchedApp = action.targetApp;
          } else if (action.kind === "open_url" || action.kind === "open_path") {
            const notRun = plan.actions.slice(actionIndex + 1);
            if (notRun.length > 0) {
              const opened = action.kind === "open_url" ? "the link" : "the file";
              if (plan.done === undefined) {
                // A single-step plan has no next look: report the rest as not run.
                return await cancelForScreenChange(
                  `Opened ${opened}. ${notRun.length === 1 ? "The next step did" : `The next ${notRun.length} steps did`} not run because the screen changed; ask again to continue.`,
                );
              }
              for (const skipped of notRun) {
                stepRecord.push({
                  kind: skipped.kind,
                  ...(skipped.label !== undefined ? { label: skipped.label } : {}),
                  ...(skipped.targetApp !== undefined ? { targetApp: skipped.targetApp } : {}),
                  outcome: `not run: the screen changed after ${action.kind}`,
                });
              }
              endedStepAfterOpen = true;
              break;
            }
          } else if (this.adapter.screenFingerprint !== undefined) {
            // Refresh baseline after our own step when still in the same app so an intentional
            // window-title change caused by this step does not cancel the remaining plan steps.
            const postFp = await this.adapter.screenFingerprint();
            if (isAborted()) {
              return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
            }
            if (
              postFp !== null &&
              (baseline.bundleId === "" ||
                baseline.bundleId === "unknown" ||
                postFp.bundleId === baseline.bundleId)
            ) {
              baseline = {
                bundleId: postFp.bundleId,
                appName: postFp.appName,
                windowTitle: postFp.windowTitle,
                fullHash: postFp.screenHash,
                baseHash: baseScreenHashOf(postFp.screenHash),
              };
            }
          }
        }

        if (isAborted()) {
          return haltedOutcome(executedActionIds, usedLayoutCache, captureMs, plannerMs);
        }

        if (isFinalStep && !endedStepAfterOpen) {
          await this.maybeSpeak(plan.replyText, turnController.signal);
          return {
            status: "completed_planned",
            executedActionIds,
            usedLayoutCache,
            replyText: plan.replyText,
            ...(step > 1 ? { stepsRun: step } : {}),
            timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
          };
        }
        stepHistory.push({
          step,
          ...(endedStepAfterOpen
            ? {
                progressNote: `Step ended after opening; later actions did not run. Plan again from the new look.${plan.progressNote ? ` ${plan.progressNote}` : ""}`,
              }
            : plan.progressNote
              ? { progressNote: plan.progressNote }
              : {}),
          actions: stepRecord,
        });
      }
    } finally {
      if (this.activeTurnController === turnController) {
        this.activeTurnController = null;
      }
      turnLease?.release();
      if (legacyLockAcquired) {
        this.lock.release("jarvis2");
      }
      if (this.activeTurnSettled === turnSettled) {
        this.activeTurnSettled = null;
      }
      markTurnSettled();
    }
  }

  /**
   * Runs one action. Only a LAN open_url the user approved with a physical click tells the helper
   * so (`approvedLocal`); a public address approved for its query, or a harmless one, never does.
   */
  private dispatchApprovedAware(
    action: Jarvis2ProposedAction,
    decision: Jarvis2SafetyVerdict["decision"],
  ): Promise<Jarvis2ExecutionReceipt> {
    if (
      action.kind === "open_url" &&
      decision === "confirm_physical_click" &&
      isJarvis2LocalNetworkOpenUrl(action.url)
    ) {
      return this.adapter.executeAction(action, { approvedLocal: true });
    }
    return this.adapter.executeAction(action);
  }

  /**
   * After a physical-click approval of a scroll: re-reads the element under the pointer and
   * returns why to cancel when its owner is no longer the app the scroll was classified with
   * (the element's owner, or the frontmost app when none was read). Never moves the pointer.
   */
  private async pointerMovedSinceClassified(
    classified: Jarvis2NativeElementInfo | null,
    frontmost: { readonly bundleId: string; readonly appName: string },
  ): Promise<string | null> {
    if (this.adapter.elementUnderPointer === undefined) return null;
    const ownerKey = (info: Jarvis2NativeElementInfo | null) =>
      ((info?.ownerBundleId ?? "").trim() || (info?.ownerAppName ?? "").trim()).toLowerCase();
    const classifiedKey = ownerKey(classified) || frontmost.bundleId.trim().toLowerCase();
    const appName = (classified?.ownerAppName ?? "").trim() || frontmost.appName || "the app";
    const now = await this.adapter.elementUnderPointer().catch(() => null);
    const nowKey = ownerKey(now);
    if (nowKey.length === 0) {
      return "Cancelled approved scroll because the app under the pointer could not be read.";
    }
    if (nowKey !== classifiedKey) {
      return `Move the pointer back over ${appName} and ask again.`;
    }
    return null;
  }

  /**
   * "stop, I meant X": abort the running turn (planner call, pending approval, next step) and wait
   * until it has released its lease, so the correction never interleaves with the stopped turn.
   * The session stays open; a plain "stop" still ends it through `triggerTakeover`.
   */
  private async cancelActiveTurnForCorrection(): Promise<void> {
    const controller = this.activeTurnController;
    if (controller === null) return;
    const settled = this.activeTurnSettled;
    controller.abort("correction");
    try {
      await this.adapter.cancelTurn?.();
    } catch {
      // Best-effort: stops speech and hides any approval panel.
    }
    await settled;
  }

  /**
   * A partial "stop" while a turn runs: abort the turn (planner call, pending approval, next
   * step) and cancel the helper's in-flight gesture, speech and approval panel, but keep the
   * microphone open so the final transcript can still say "stop, I meant X". The session ends
   * on a final that is not a correction, or when the grace runs out with no final.
   */
  private async haltTurnForPartialStop(): Promise<void> {
    if (this.pendingStop === null) {
      const entry: { cancelTimer: () => void } = { cancelTimer: () => {} };
      this.pendingStop = entry;
      entry.cancelTimer = this.setTimer(() => {
        if (this.pendingStop !== entry) return;
        this.pendingStop = null;
        void this.triggerTakeover("stop_button");
      }, this.stopGraceMs);
    }
    this.lastInstantStep = null;
    this.activeTurnController?.abort("partial_stop");
    try {
      await this.adapter.cancelTurn?.();
    } catch {
      // Best-effort: stops gestures and speech and hides any approval panel.
    }
  }

  /** The real frontmost app for classifying an instant step, or null when it cannot be read. */
  private async readFrontmostForInstant(): Promise<Jarvis2ScreenFingerprint | null> {
    try {
      const fp =
        this.adapter.screenFingerprint !== undefined
          ? await this.adapter.screenFingerprint()
          : await this.adapter.captureLook(false, { includeScreenshot: false }).then((look) => ({
              bundleId: look.bundleId,
              appName: look.appName,
              windowTitle: look.windowTitle,
              screenHash: look.screenHash ?? "",
            }));
      if (fp === null) return null;
      const unknown =
        (fp.bundleId === "" || fp.bundleId === "unknown") &&
        (fp.appName === "" || fp.appName === "Unknown");
      return unknown ? null : fp;
    } catch {
      return null;
    }
  }

  /**
   * One instant step (scroll, focus_app, hotkey, type_text, or a repeat of the last harmless one).
   * The step is classified with the real frontmost app like a planner step; abort and stop are
   * re-checked after every await and right before dispatch.
   */
  private async runInstantStep(
    instant: Extract<Jarvis2InstantCommand, { kind: "instant_action" | "repeat_last" }>,
    signal: AbortSignal,
    isAborted: () => boolean,
    startMs: number,
  ): Promise<Jarvis2TurnOutcome> {
    const outcome = (
      status: Jarvis2TurnOutcome["status"],
      replyText: string,
      executedActionIds: readonly string[] = [],
    ): Jarvis2TurnOutcome => ({
      status,
      executedActionIds,
      usedLayoutCache: false,
      replyText,
      ...(status === "halted_takeover"
        ? { takeoverReason: this.haltedReason ?? "stop_button" }
        : {}),
      timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
    });
    const halted = () => outcome("halted_takeover", "");

    const repeating = instant.kind === "repeat_last";
    const last = this.lastInstantStep;
    // Forget the step now; it is recorded again only after it runs as harmless_immediate.
    this.lastInstantStep = null;
    let action: Jarvis2ProposedAction;
    if (repeating) {
      if (last === null || this.nowMs() - last.atMs > JARVIS2_INSTANT_REPEAT_WINDOW_MS) {
        const reply = "There is no recent step to repeat.";
        await this.maybeSpeak(reply, signal);
        return isAborted() ? halted() : outcome("ignored", reply);
      }
      action = last.action;
    } else {
      action = instant.action;
    }

    // open_app and focus_app are judged by their target alone; every other step by the real
    // frontmost app, so "type ..." while Persi or a terminal is in front meets its guard.
    let frontmost: Jarvis2ScreenFingerprint | null = null;
    if (action.kind !== "open_app" && action.kind !== "focus_app") {
      frontmost = await this.readFrontmostForInstant();
      if (isAborted()) return halted();
      if (frontmost === null) {
        const reply = "I could not verify the frontmost app, so I did nothing.";
        await this.maybeSpeak(reply, signal);
        return isAborted() ? halted() : outcome("cancelled_screen_changed", reply);
      }
    }
    // A scroll posts at the pointer, so the app that owns the element under it counts too.
    let pointerElement: Jarvis2NativeElementInfo | null = null;
    const pointerChecked = action.kind === "scroll" && this.adapter.elementUnderPointer !== undefined;
    if (pointerChecked) {
      pointerElement = await this.adapter.elementUnderPointer!().catch(() => null);
      if (isAborted()) return halted();
    }
    const context: Jarvis2ActionSafetyContext | undefined =
      frontmost === null
        ? undefined
        : {
            frontmostApp: frontmost.appName,
            frontmostBundleId: frontmost.bundleId,
            ...(pointerChecked ? { elementUnderPointerChecked: true } : {}),
            ...(pointerElement?.role ? { elementUnderPointerRole: pointerElement.role } : {}),
            ...(pointerElement?.title ? { elementUnderPointerTitle: pointerElement.title } : {}),
            ...(pointerElement?.ownerAppName
              ? { elementUnderPointerOwnerApp: pointerElement.ownerAppName }
              : {}),
            ...(pointerElement?.ownerBundleId
              ? { elementUnderPointerOwnerBundleId: pointerElement.ownerBundleId }
              : {}),
          };

    const verdict = classifyJarvis2Action(action, context);
    if (verdict.decision === "blocked") {
      return outcome("denied_approval", verdict.reason);
    }
    if (verdict.decision === "confirm_physical_click") {
      if (repeating) {
        return outcome(
          "denied_approval",
          "I only repeat harmless steps. Say the command again to approve it.",
        );
      }
      const decision = await this.awaitPhysicalApproval(
        action,
        verdict.reason,
        signal,
        formatJarvis2ApprovalSummary(action, context),
      );
      if (isAborted()) return halted();
      if (!decision.approved || decision.method !== "physical_click") {
        return outcome(
          "denied_approval",
          "Action paused; physical click approval was not granted.",
        );
      }
      if (frontmost !== null && this.adapter.screenFingerprint !== undefined) {
        const afterApproval = await this.adapter.screenFingerprint();
        if (isAborted()) return halted();
        const baseline = {
          bundleId: frontmost.bundleId,
          windowTitle: frontmost.windowTitle,
          fullHash: frontmost.screenHash,
          baseHash: baseScreenHashOf(frontmost.screenHash),
        };
        if (afterApproval === null || hasUnexpectedScreenChange(baseline, afterApproval)) {
          if (this.adapter.cancelTurn !== undefined) await this.adapter.cancelTurn();
          return outcome(
            "cancelled_screen_changed",
            "Cancelled approved action because the screen changed.",
          );
        }
      }
      if (action.kind === "scroll" && frontmost !== null) {
        const moved = await this.pointerMovedSinceClassified(pointerElement, frontmost);
        if (isAborted()) return halted();
        if (moved !== null) {
          if (this.adapter.cancelTurn !== undefined) await this.adapter.cancelTurn();
          await this.maybeSpeak(moved, signal);
          return isAborted() ? halted() : outcome("cancelled_screen_changed", moved);
        }
      }
    }

    if (isAborted()) return halted();
    const receipt: Jarvis2ExecutionReceipt = await (
      action.kind === "open_app"
        ? this.adapter.openApp(action.targetApp ?? "")
        : this.dispatchApprovedAware(action, verdict.decision)
    ).catch((error: unknown) => ({
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    }));
    if (isAborted()) return halted();
    if (!receipt.ok) {
      const reply = `Stopped because ${action.kind} failed: ${receipt.detail}`;
      await this.maybeSpeak(reply, signal);
      return isAborted() ? halted() : outcome("action_failed", reply);
    }
    if (verdict.decision === "harmless_immediate") {
      this.lastInstantStep = { action, atMs: this.nowMs() };
    }
    const reply = describeInstantStep(action);
    await this.maybeSpeak(reply, signal);
    return outcome("completed_instant", reply, [action.id]);
  }
}

function describeInstantStep(action: Jarvis2ProposedAction): string {
  switch (action.kind) {
    case "scroll":
      return (action.deltaY ?? 0) < 0 ? "Scrolled down." : "Scrolled up.";
    case "focus_app":
      return `Switched to ${action.targetApp ?? "the app"}.`;
    case "open_app":
      return `Opened ${action.targetApp ?? "the app"}.`;
    case "hotkey":
      return `Pressed ${action.hotkey ?? "the keys"}.`;
    case "type_text":
      return "Typed it.";
    default:
      return "Done.";
  }
}

/** The helper's detail is `installed|path=<path>|version=<v>|running=<bool>` or a reason. */
export function describeInstalledPersi(
  kind: "find_persi" | "open_persi",
  receipt: Jarvis2ExecutionReceipt,
): string {
  if (!receipt.ok) {
    if (receipt.detail.startsWith("persi_not_installed")) {
      return "I could not find the installed Persi app in Applications.";
    }
    return kind === "find_persi"
      ? `I could not look up Persi: ${receipt.detail}`
      : `Could not open Persi: ${receipt.detail}`;
  }
  if (kind === "open_persi") return "Opened Persi.";
  const fields = new Map(
    receipt.detail
      .split("|")
      .slice(1)
      .map((part) => {
        const at = part.indexOf("=");
        return [part.slice(0, at), part.slice(at + 1)] as const;
      }),
  );
  const path = fields.get("path") ?? "Applications";
  const version = fields.get("version");
  const running = fields.get("running") === "true";
  return `Persi${version ? ` ${version}` : ""} is installed at ${path}${
    running ? " and is running" : ""
  }. Say "open Persi" to bring it forward.`;
}
