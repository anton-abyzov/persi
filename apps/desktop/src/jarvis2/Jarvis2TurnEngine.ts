/**
 * From-scratch Jarvis 2 desktop turn engine.
 *
 * - Mutual-exclusion lock (`Jarvis2ControlLock`, backed by `liveControlGate` in production)
 *   prevents contention with legacy Persi Jarvis (`liveAgent`).
 * - 0 ms instant Mac app-open / stop routing before any vision model round-trip.
 * - Hybrid single-shot capture + AX + ephemeral unfamiliar-app visual layout orientation cache.
 * - Mid-turn screen-change guard: re-checks the active screen fingerprint before each planned
 *   action and cancels remaining actions (`cancelled_screen_changed`) if the user or OS switched
 *   windows unexpectedly.
 * - Deterministic safety gate: harmless steps run immediately; irreversible steps pause for
 *   physical-click approval (voice-only approval is explicitly rejected).
 * - Hardware-priority stop (`esc_double_tap`, `mouse_move`, `stop_button`) aborts immediately.
 */
import {
  Jarvis2LayoutCache,
  classifyJarvis2Action,
  parseInstantMacCommand,
  type Jarvis2LayoutOrientation,
  type Jarvis2ProposedAction,
  type Jarvis2TakeoverReason,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import type {
  Jarvis2PlatformAdapter,
  Jarvis2ScreenFingerprint,
  Jarvis2ScreenLook,
} from "./Jarvis2HelperPipe.ts";
import type { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";

export interface Jarvis2ControlLock {
  acquire(requester: "legacy" | "jarvis2"): boolean;
  release(requester: "legacy" | "jarvis2"): void;
  readonly currentOwner: "none" | "legacy" | "jarvis2";
}

export class Jarvis2EngineLock implements Jarvis2ControlLock {
  private owner: "none" | "legacy" | "jarvis2" = "none";

  acquire(requester: "legacy" | "jarvis2"): boolean {
    if (this.owner !== "none" && this.owner !== requester) return false;
    this.owner = requester;
    return true;
  }

  release(requester: "legacy" | "jarvis2"): void {
    if (this.owner === requester) this.owner = "none";
  }

  get currentOwner(): "none" | "legacy" | "jarvis2" {
    return this.owner;
  }
}

export interface Jarvis2PhysicalApprovalResult {
  readonly approved: boolean;
  readonly method: "physical_click" | "voice" | "timeout" | "cancelled";
}

export interface Jarvis2TurnPlan {
  readonly replyText: string;
  readonly actions: readonly Jarvis2ProposedAction[];
  readonly discoveredLayout?: Jarvis2LayoutOrientation | undefined;
}

export interface Jarvis2TurnOutcome {
  readonly status:
    | "completed_instant"
    | "completed_planned"
    | "ignored"
    | "halted_takeover"
    | "blocked_lock"
    | "denied_approval"
    | "cancelled_screen_changed";
  readonly executedActionIds: readonly string[];
  readonly usedLayoutCache: boolean;
  readonly replyText: string;
  readonly takeoverReason?: Jarvis2TakeoverReason;
  readonly timingMs: {
    readonly captureMs: number;
    readonly plannerMs: number;
    readonly totalMs: number;
  };
}

function baseScreenHashOf(hash: string | undefined): string {
  if (!hash) return "";
  return hash.split("-")[0] ?? "";
}

function hasUnexpectedScreenChange(
  baseline: {
    readonly bundleId: string;
    readonly windowTitle: string;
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
  return false;
}

export class Jarvis2TurnEngine {
  private readonly adapter: Jarvis2PlatformAdapter;
  private readonly voice: Jarvis2VoiceCoordinator;
  private readonly lock: Jarvis2ControlLock;
  private readonly layoutCache: Jarvis2LayoutCache;
  private readonly nowMs: () => number;
  private readonly requestPlan: (input: {
    readonly transcript: string;
    readonly look: Jarvis2ScreenLook;
    readonly cachedLayout: Jarvis2LayoutOrientation | null;
  }) => Promise<Jarvis2TurnPlan>;
  private readonly awaitPhysicalApproval: (
    action: Jarvis2ProposedAction,
    reason: string,
  ) => Promise<Jarvis2PhysicalApprovalResult>;

  private activeTurn = false;
  private haltedReason: Jarvis2TakeoverReason | null = null;

  constructor(options: {
    readonly adapter: Jarvis2PlatformAdapter;
    readonly voice: Jarvis2VoiceCoordinator;
    readonly lock: Jarvis2ControlLock;
    readonly layoutCache?: Jarvis2LayoutCache;
    readonly nowMs: () => number;
    readonly requestPlan: (input: {
      readonly transcript: string;
      readonly look: Jarvis2ScreenLook;
      readonly cachedLayout: Jarvis2LayoutOrientation | null;
    }) => Promise<Jarvis2TurnPlan>;
    readonly awaitPhysicalApproval: (
      action: Jarvis2ProposedAction,
      reason: string,
    ) => Promise<Jarvis2PhysicalApprovalResult>;
  }) {
    this.adapter = options.adapter;
    this.voice = options.voice;
    this.lock = options.lock;
    this.layoutCache = options.layoutCache ?? new Jarvis2LayoutCache();
    this.nowMs = options.nowMs;
    this.requestPlan = options.requestPlan;
    this.awaitPhysicalApproval = options.awaitPhysicalApproval;
  }

  async triggerTakeover(reason: Jarvis2TakeoverReason): Promise<void> {
    this.haltedReason = reason;
    this.activeTurn = false;
    await this.adapter.haltExecution();
    await this.voice.handleTakeover(reason);
  }

  async handleUtterance(
    rawTranscript: string,
    options?: { readonly isPartial?: boolean },
  ): Promise<Jarvis2TurnOutcome> {
    const startMs = this.nowMs();
    const isPartial = options?.isPartial ?? false;
    const instant = parseInstantMacCommand(rawTranscript, {
      isPartial,
      turnActive: this.activeTurn,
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

    if (!this.lock.acquire("jarvis2")) {
      return {
        status: "blocked_lock",
        executedActionIds: [],
        usedLayoutCache: false,
        replyText: "Another Jarvis session holds control.",
        timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
      };
    }

    this.haltedReason = null;
    this.activeTurn = true;
    try {
      if (instant.kind === "open_app") {
        const opened = await this.adapter.openApp(instant.canonicalApp);
        const reply = opened.ok
          ? `Opened ${instant.canonicalApp}.`
          : `Could not open ${instant.canonicalApp}: ${opened.detail}`;
        await this.voice.speakReply(reply);
        return {
          status: "completed_instant",
          executedActionIds: opened.ok ? [`instant-open-${instant.canonicalApp}`] : [],
          usedLayoutCache: false,
          replyText: reply,
          timingMs: { captureMs: 0, plannerMs: 0, totalMs: this.nowMs() - startMs },
        };
      }

      const captureStart = this.nowMs();
      const look = await this.adapter.captureLook(true);
      const captureMs = this.nowMs() - captureStart;

      if (this.haltedReason !== null) {
        return {
          status: "halted_takeover",
          executedActionIds: [],
          usedLayoutCache: false,
          replyText: "",
          takeoverReason: this.haltedReason,
          timingMs: { captureMs, plannerMs: 0, totalMs: this.nowMs() - startMs },
        };
      }

      const cachedLayout =
        look.layoutOrientation ??
        this.layoutCache.get(
          look.bundleId,
          look.windowTitle,
          look.viewportWidth,
          look.viewportHeight,
          this.nowMs(),
        );
      const usedLayoutCache = cachedLayout !== null;

      const plannerStart = this.nowMs();
      const plan = await this.requestPlan({
        transcript: instant.transcript,
        look,
        cachedLayout,
      });
      const plannerMs = this.nowMs() - plannerStart;

      if (plan.discoveredLayout !== undefined) {
        this.layoutCache.put(plan.discoveredLayout, this.nowMs());
      }

      let baseline = {
        bundleId: look.bundleId,
        windowTitle: look.windowTitle,
        baseHash: baseScreenHashOf(look.screenHash),
      };
      let previousActionSwitchedContext = false;
      const executedActionIds: string[] = [];

      for (const action of plan.actions) {
        if (this.haltedReason !== null) {
          return {
            status: "halted_takeover",
            executedActionIds,
            usedLayoutCache,
            replyText: "",
            takeoverReason: this.haltedReason,
            timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
          };
        }

        // Screen-change cancellation invariant: unless the previous action in this batch
        // intentionally switched apps, abort immediately if the foreground screen changed.
        if (this.adapter.screenFingerprint !== undefined) {
          const current = await this.adapter.screenFingerprint();
          if (current !== null) {
            if (previousActionSwitchedContext) {
              baseline = {
                bundleId: current.bundleId,
                windowTitle: current.windowTitle,
                baseHash: baseScreenHashOf(current.screenHash),
              };
              previousActionSwitchedContext = false;
            } else if (hasUnexpectedScreenChange(baseline, current)) {
              await this.adapter.haltExecution();
              const cancelReply = "Cancelled remaining actions because the screen changed.";
              await this.voice.speakReply(cancelReply);
              return {
                status: "cancelled_screen_changed",
                executedActionIds,
                usedLayoutCache,
                replyText: cancelReply,
                timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
              };
            }
          }
        }

        const verdict = classifyJarvis2Action(action);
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
          const decision = await this.awaitPhysicalApproval(action, verdict.reason);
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
          // Re-verify the screen did not change while waiting for physical-click approval.
          if (this.adapter.screenFingerprint !== undefined) {
            const afterApproval = await this.adapter.screenFingerprint();
            if (afterApproval !== null && hasUnexpectedScreenChange(baseline, afterApproval)) {
              await this.adapter.haltExecution();
              const cancelReply = "Cancelled approved action because the screen changed.";
              await this.voice.speakReply(cancelReply);
              return {
                status: "cancelled_screen_changed",
                executedActionIds,
                usedLayoutCache,
                replyText: cancelReply,
                timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
              };
            }
          }
        }

        const receipt = await this.adapter.executeAction(action);
        if (receipt.ok) {
          executedActionIds.push(action.id);
          if (action.kind === "open_app" || action.kind === "focus_app") {
            previousActionSwitchedContext = true;
          }
        }
      }

      if (this.haltedReason !== null) {
        return {
          status: "halted_takeover",
          executedActionIds,
          usedLayoutCache,
          replyText: "",
          takeoverReason: this.haltedReason,
          timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
        };
      }

      await this.voice.speakReply(plan.replyText);
      return {
        status: "completed_planned",
        executedActionIds,
        usedLayoutCache,
        replyText: plan.replyText,
        timingMs: { captureMs, plannerMs, totalMs: this.nowMs() - startMs },
      };
    } finally {
      this.activeTurn = false;
      this.lock.release("jarvis2");
    }
  }
}
