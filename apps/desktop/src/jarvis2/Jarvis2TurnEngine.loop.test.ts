import { describe, expect, it } from "vite-plus/test";
import { JARVIS2_PLATFORM_MATRIX } from "@specweave-studio/shared/jarvis2/protocol";
import {
  JARVIS2_LOOP_MAX_STEPS,
  JARVIS2_PROPOSED_ACTION_FIELDS,
  parseInstantMacCommand,
  type Jarvis2ProposedAction,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import type {
  Jarvis2ExecutionReceipt,
  Jarvis2PlatformAdapter,
  Jarvis2ScreenLook,
} from "./Jarvis2HelperPipe.ts";
import {
  Jarvis2EngineLock,
  Jarvis2TurnEngine,
  jarvis2PlanSignature,
  type Jarvis2LoopBudget,
  type Jarvis2PhysicalApprovalResult,
  type Jarvis2PlanRequestInput,
  type Jarvis2StepProgress,
  type Jarvis2TurnPlan,
} from "./Jarvis2TurnEngine.ts";
import { decodeServerTurnResultToPlan } from "./Jarvis2DesktopService.ts";
import { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const SAFARI_LOOK: Jarvis2ScreenLook = {
  bundleId: "com.apple.Safari",
  appName: "Safari",
  windowTitle: "Start",
  viewportWidth: 1512,
  viewportHeight: 982,
  axSummary: "",
  hasScreenshot: false,
  screenHash: "h1",
  layoutOrientation: null,
};

const PERSI_LOOK: Jarvis2ScreenLook = {
  ...SAFARI_LOOK,
  bundleId: "com.specweave.studio",
  appName: "Persi",
  windowTitle: "Persi",
};

const scroll = (id: string, deltaY: number): Jarvis2ProposedAction => ({
  id,
  kind: "scroll",
  deltaY,
});

type PlanStep =
  | Jarvis2TurnPlan
  | ((input: Jarvis2PlanRequestInput) => Jarvis2TurnPlan | Promise<Jarvis2TurnPlan>);

/**
 * Deterministic loop harness: scripted planner steps, scripted looks, recorded dispatches and
 * approvals, and a manual clock. No timers and no sleeps.
 */
function makeLoopHarness(options: {
  readonly plans: readonly PlanStep[];
  readonly looks?: readonly Jarvis2ScreenLook[];
  readonly loopBudget?: Jarvis2LoopBudget;
  readonly executeAction?: (
    action: Jarvis2ProposedAction,
    ctx: { readonly setClock: (ms: number) => void },
  ) => Promise<Jarvis2ExecutionReceipt> | Jarvis2ExecutionReceipt;
  readonly captureLook?: (index: number) => Promise<Jarvis2ScreenLook> | undefined;
  readonly approve?: (action: Jarvis2ProposedAction) => Jarvis2PhysicalApprovalResult;
  readonly onStepProgress?: (progress: Jarvis2StepProgress) => void;
}) {
  let clock = 0;
  const setClock = (ms: number) => {
    clock = ms;
  };
  const dispatched: string[] = [];
  const planInputs: Jarvis2PlanRequestInput[] = [];
  const approvals: string[] = [];
  const progress: Jarvis2StepProgress[] = [];
  let captures = 0;
  let halts = 0;

  const adapter: Jarvis2PlatformAdapter = {
    rollout: JARVIS2_PLATFORM_MATRIX.macos,
    openApp: async () => ({ ok: true, detail: "ok" }),
    captureLook: async () => {
      const index = captures;
      captures += 1;
      const custom = options.captureLook?.(index);
      if (custom !== undefined) return await custom;
      const looks = options.looks ?? [SAFARI_LOOK];
      return looks[Math.min(index, looks.length - 1)]!;
    },
    executeAction: async (action) => {
      dispatched.push(action.id);
      if (options.executeAction !== undefined) {
        return await options.executeAction(action, { setClock });
      }
      return { ok: true, detail: "ok" };
    },
    haltExecution: async () => {
      halts += 1;
    },
  };

  const voice = new Jarvis2VoiceCoordinator({
    transport: {
      startListening: async () => {},
      stopListening: async () => {},
      speak: async () => {},
      stopSpeaking: async () => {},
    },
    speechEngine: "apple-speech",
    voiceOutput: "macos-avspeech",
    voiceName: null,
    halfDuplexEchoSafe: true,
  });

  const engine = new Jarvis2TurnEngine({
    adapter,
    voice,
    lock: new Jarvis2EngineLock(),
    speakReplies: false,
    nowMs: () => clock,
    ...(options.loopBudget !== undefined ? { loopBudget: options.loopBudget } : {}),
    onStepProgress: (p) => {
      progress.push(p);
      options.onStepProgress?.(p);
    },
    requestPlan: async (input) => {
      planInputs.push(input);
      const index = planInputs.length - 1;
      const scripted = options.plans[Math.min(index, options.plans.length - 1)]!;
      return typeof scripted === "function" ? await scripted(input) : scripted;
    },
    awaitPhysicalApproval: async (action) => {
      approvals.push(action.id);
      return options.approve?.(action) ?? { approved: false, method: "cancelled" };
    },
  });

  return {
    engine,
    dispatched,
    planInputs,
    approvals,
    progress,
    setClock,
    get captures() {
      return captures;
    },
    get halts() {
      return halts;
    },
  };
}

describe("Jarvis 2 multi-step look-act-look loop", () => {
  it("runs capture, plan and act per step until done, sending concise history", async () => {
    const h = makeLoopHarness({
      plans: [
        {
          replyText: "",
          actions: [{ id: "a1", kind: "click", x: 10, y: 10, label: "Next" }],
          done: false,
          progressNote: "Focused search",
        },
        {
          replyText: "",
          actions: [{ id: "a2", kind: "type_text", text: "secret words", label: "Query" }],
          done: false,
        },
        { replyText: "Searched.", actions: [scroll("a3", 200)], done: true },
      ],
    });

    const outcome = await h.engine.handleUtterance("search for cats and open the first result");

    expect(outcome.status).toBe("completed_planned");
    expect(outcome.replyText).toBe("Searched.");
    expect(outcome.executedActionIds).toEqual(["a1", "a2", "a3"]);
    expect(outcome.stepsRun).toBe(3);
    expect(h.captures).toBe(3);
    expect(h.planInputs.map((p) => p.stepIndex)).toEqual([1, 2, 3]);
    expect(h.planInputs[0]!.stepHistory).toEqual([]);
    expect(h.planInputs[2]!.stepHistory).toEqual([
      {
        step: 1,
        progressNote: "Focused search",
        actions: [{ kind: "click", label: "Next", outcome: "ok" }],
      },
      { step: 2, actions: [{ kind: "type_text", label: "Query", outcome: "ok" }] },
    ]);
    // Typed text never goes back to the planner in the history.
    expect(JSON.stringify(h.planInputs[2]!.stepHistory)).not.toContain("secret words");
    expect(h.progress.map((p) => [p.step, p.final, p.note])).toEqual([
      [1, false, "Focused search"],
      [2, false, ""],
      [3, true, ""],
    ]);
  });

  it("ends the step after open_url so the rest is planned again from a fresh look", async () => {
    // Before the fix the click ran on whatever page or app open_url brought forward.
    for (const done of [false, true]) {
      const h = makeLoopHarness({
        plans: [
          {
            replyText: "",
            actions: [
              { id: "u", kind: "open_url", url: "https://example.com/" },
              { id: "c", kind: "click", x: 10, y: 10, label: "Search" },
            ],
            done,
          },
          { replyText: "Searched.", actions: [scroll("s2", -100)], done: true },
        ],
      });

      const outcome = await h.engine.handleUtterance("open example dot com and click search");

      expect(outcome.status, String(done)).toBe("completed_planned");
      expect(outcome.replyText).toBe("Searched.");
      expect(h.dispatched).toEqual(["u", "s2"]);
      expect(h.captures).toBe(2);
      expect(h.planInputs[1]!.stepHistory).toEqual([
        {
          step: 1,
          progressNote:
            "Step ended after opening; later actions did not run. Plan again from the new look.",
          actions: [
            { kind: "open_url", outcome: "ok" },
            { kind: "click", label: "Search", outcome: "not run: the screen changed after open_url" },
          ],
        },
      ]);
    }
  });

  it("keeps a legacy plan without a done flag as one step", async () => {
    const h = makeLoopHarness({
      plans: [{ replyText: "Done.", actions: [scroll("only", 100)] }],
    });

    const outcome = await h.engine.handleUtterance("scroll down a bit please");

    expect(outcome.status).toBe("completed_planned");
    expect(outcome.executedActionIds).toEqual(["only"]);
    expect(outcome.stepsRun).toBeUndefined();
    expect(h.captures).toBe(1);
    expect(h.planInputs).toHaveLength(1);
    expect(h.planInputs[0]!.stepIndex).toBe(1);
  });

  it("decodes done and progressNote, and leaves legacy responses without them", () => {
    const withLoop = decodeServerTurnResultToPlan({
      ok: true,
      value: { ok: true, replyText: "", actions: [], done: false, progressNote: "Opened menu" },
    });
    expect(withLoop.done).toBe(false);
    expect(withLoop.progressNote).toBe("Opened menu");
    const legacy = decodeServerTurnResultToPlan({
      ok: true,
      value: { ok: true, replyText: "Hi", actions: [] },
    });
    expect(legacy.done).toBeUndefined();
    expect("progressNote" in legacy).toBe(false);
  });

  it("stops at the step budget without asking the planner again", async () => {
    let n = 0;
    const h = makeLoopHarness({
      loopBudget: { maxSteps: 3 },
      plans: [() => ({ replyText: "", actions: [scroll(`s${++n}`, n * 10)], done: false })],
    });

    const outcome = await h.engine.handleUtterance("keep scrolling through the page");

    expect(outcome.status).toBe("budget_exhausted");
    expect(outcome.budgetReason).toBe("max_steps");
    expect(outcome.stepsRun).toBe(3);
    expect(outcome.executedActionIds).toEqual(["s1", "s2", "s3"]);
    expect(h.planInputs).toHaveLength(3);
    expect(h.captures).toBe(3);
    expect(JARVIS2_LOOP_MAX_STEPS).toBe(12);
  });

  it("stops on the wall-time budget mid-step and never dispatches later actions", async () => {
    const h = makeLoopHarness({
      plans: [
        { replyText: "", actions: [scroll("a1", 10)], done: false },
        { replyText: "", actions: [scroll("b1", 20), scroll("b2", 30)], done: false },
      ],
      executeAction: (action, { setClock }) => {
        if (action.id === "b1") setClock(5 * 60_000 + 1);
        return { ok: true, detail: "ok" };
      },
    });

    const outcome = await h.engine.handleUtterance("scroll through the whole article");

    expect(outcome.status).toBe("budget_exhausted");
    expect(outcome.budgetReason).toBe("wall_time");
    expect(h.dispatched).toEqual(["a1", "b1"]);
    expect(outcome.executedActionIds).toEqual(["a1", "b1"]);
  });

  it("drops a plan that arrives after the wall-time deadline", async () => {
    const h = makeLoopHarness({
      loopBudget: { maxWallMs: 1_000 },
      plans: [
        { replyText: "", actions: [scroll("a1", 10)], done: false },
        () => {
          h.setClock(1_000);
          return { replyText: "", actions: [scroll("late", 20)], done: true };
        },
      ],
    });

    const outcome = await h.engine.handleUtterance("scroll through the whole article");

    expect(outcome.status).toBe("budget_exhausted");
    expect(outcome.budgetReason).toBe("wall_time");
    expect(h.dispatched).toEqual(["a1"]);
  });

  it("stops after two identical consecutive plans without running the repeat", async () => {
    let n = 0;
    const h = makeLoopHarness({
      plans: [
        () => ({
          replyText: "",
          // Fresh ids each time: a renumbered identical plan still counts as repeating.
          actions: [{ id: `c${++n}`, kind: "click", x: 5, y: 5, label: "Next" }],
          done: false,
        }),
      ],
    });

    const outcome = await h.engine.handleUtterance("click next until the end of the wizard");

    expect(outcome.status).toBe("budget_exhausted");
    expect(outcome.budgetReason).toBe("repeated_plan");
    expect(h.dispatched).toEqual(["c1"]);
    expect(h.planInputs).toHaveLength(2);
  });

  it("plan signature counts every action schema field except the id", () => {
    // Two values per field; a new schema field without an entry here fails the test.
    const samples: Record<string, readonly [unknown, unknown]> = {
      kind: ["click", "drag"],
      targetApp: ["Safari", "Notes"],
      label: ["Next", "Back"],
      text: ["a", "b"],
      hotkey: ["cmd+l", "cmd+t"],
      x: [1, 2],
      y: [1, 2],
      deltaX: [1, 2],
      deltaY: [1, 2],
      irreversibleHint: [false, true],
      destination: ["settings", "models"],
      toX: [10, 20],
      toY: [10, 20],
      points: [
        [
          { x: 1, y: 1 },
          { x: 2, y: 2 },
        ],
        [
          { x: 1, y: 1 },
          { x: 3, y: 3 },
        ],
      ],
      url: ["https://example.com/a", "https://example.com/b"],
      path: ["/Users/me/a.txt", "/Users/me/b.txt"],
    };
    expect(JARVIS2_PROPOSED_ACTION_FIELDS).toEqual(
      expect.arrayContaining(["toX", "toY", "points", "url", "path", "destination"]),
    );
    for (const field of JARVIS2_PROPOSED_ACTION_FIELDS) {
      if (field === "id") continue;
      const pair = samples[field];
      expect(pair, `add sample values for schema field ${field}`).toBeDefined();
      const withValue = (value: unknown): Jarvis2TurnPlan => ({
        replyText: "",
        actions: [{ id: `x-${String(value)}`, kind: "drag", [field]: value } as Jarvis2ProposedAction],
      });
      expect(
        jarvis2PlanSignature(withValue(pair![0])),
        `signature ignores ${field}`,
      ).not.toBe(jarvis2PlanSignature(withValue(pair![1])));
    }
    // Renumbered ids alone still count as the same plan.
    expect(
      jarvis2PlanSignature({ replyText: "", actions: [{ id: "a", kind: "scroll", deltaY: 1 }] }),
    ).toBe(jarvis2PlanSignature({ replyText: "", actions: [{ id: "b", kind: "scroll", deltaY: 1 }] }));
  });

  it("drags that differ only in their end point are not a repeated plan", async () => {
    let n = 0;
    const h = makeLoopHarness({
      plans: [
        () => {
          n += 1;
          return {
            replyText: n === 3 ? "Done." : "",
            actions: [{ id: `d${n}`, kind: "drag", x: 50, y: 50, toX: 100 + n * 10, toY: 100 }],
            done: n === 3,
          };
        },
      ],
      // The gesture asks for a physical click without a verified element; approve it.
      approve: () => ({ approved: true, method: "physical_click" }),
    });

    const outcome = await h.engine.handleUtterance("drag the slider right step by step");

    expect(outcome.budgetReason).toBeUndefined();
    expect(outcome.status).toBe("completed_planned");
    expect(h.dispatched).toEqual(["d1", "d2", "d3"]);
  });

  it("halts between steps: a takeover after step 2's plan runs none of its actions", async () => {
    const h = makeLoopHarness({
      plans: [
        { replyText: "", actions: [scroll("a1", 10)], done: false },
        { replyText: "", actions: [scroll("b1", 20), scroll("b2", 30)], done: true },
      ],
      onStepProgress: (p) => {
        if (p.step === 2) void h.engine.triggerTakeover("mouse_move");
      },
    });

    const outcome = await h.engine.handleUtterance("scroll through the whole article");

    expect(outcome.status).toBe("halted_takeover");
    expect(outcome.takeoverReason).toBe("mouse_move");
    expect(h.dispatched).toEqual(["a1"]);
    expect(h.engine.isStopped).toBe(true);
  });

  it("halts during an in-flight capture before asking the planner again", async () => {
    const pendingLook = deferred<Jarvis2ScreenLook>();
    const h = makeLoopHarness({
      plans: [{ replyText: "", actions: [scroll("a1", 10)], done: false }],
      captureLook: (index) => (index === 1 ? pendingLook.promise : undefined),
    });

    const running = h.engine.handleUtterance("scroll through the whole article");
    await Promise.resolve();
    while (h.captures < 2) await Promise.resolve();
    await h.engine.triggerTakeover("stop_button");
    pendingLook.resolve(SAFARI_LOOK);
    const outcome = await running;

    expect(outcome.status).toBe("halted_takeover");
    expect(h.planInputs).toHaveLength(1);
    expect(h.dispatched).toEqual(["a1"]);
  });

  it("drops a plan that resolves after Stop during an in-flight planner call", async () => {
    const pendingPlan = deferred<Jarvis2TurnPlan>();
    const planCalled = deferred<void>();
    const h = makeLoopHarness({
      plans: [
        { replyText: "", actions: [scroll("a1", 10)], done: false },
        (input) => {
          planCalled.resolve();
          expect(input.signal.aborted).toBe(false);
          return pendingPlan.promise;
        },
      ],
    });

    const running = h.engine.handleUtterance("scroll through the whole article");
    await planCalled.promise;
    await h.engine.triggerTakeover("stop_button");
    expect(h.planInputs[1]!.signal.aborted).toBe(true);
    pendingPlan.resolve({
      replyText: "",
      actions: [scroll("late1", 20), scroll("late2", 30)],
      done: true,
    });
    const outcome = await running;

    expect(outcome.status).toBe("halted_takeover");
    expect(h.dispatched).toEqual(["a1"]);
    expect(h.halts).toBe(1);
  });

  it("a spoken partial cancel during an in-flight planner call halts the loop", async () => {
    const pendingPlan = deferred<Jarvis2TurnPlan>();
    const planCalled = deferred<void>();
    const h = makeLoopHarness({
      plans: [
        { replyText: "", actions: [scroll("a1", 10)], done: false },
        () => {
          planCalled.resolve();
          return pendingPlan.promise;
        },
      ],
    });

    const running = h.engine.handleUtterance("scroll through the whole article");
    await planCalled.promise;
    const cancel = await h.engine.handleUtterance("cancel", { isPartial: true });
    expect(cancel.status).toBe("halted_takeover");
    pendingPlan.resolve({ replyText: "", actions: [scroll("late", 20)], done: true });
    const outcome = await running;

    expect(outcome.status).toBe("halted_takeover");
    expect(h.dispatched).toEqual(["a1"]);
  });

  it("halts during an in-flight step 2 helper action and never dispatches the next", async () => {
    const pendingReceipt = deferred<Jarvis2ExecutionReceipt>();
    const actionStarted = deferred<void>();
    const h = makeLoopHarness({
      plans: [
        { replyText: "", actions: [scroll("a1", 10)], done: false },
        { replyText: "", actions: [scroll("b1", 20), scroll("b2", 30)], done: true },
      ],
      executeAction: (action) => {
        if (action.id !== "b1") return { ok: true, detail: "ok" };
        actionStarted.resolve();
        return pendingReceipt.promise;
      },
    });

    const running = h.engine.handleUtterance("scroll through the whole article");
    await actionStarted.promise;
    await h.engine.triggerTakeover("esc_double_tap");
    pendingReceipt.resolve({ ok: true, detail: "ok" });
    const outcome = await running;

    expect(outcome.status).toBe("halted_takeover");
    expect(outcome.takeoverReason).toBe("esc_double_tap");
    expect(h.dispatched).toEqual(["a1", "b1"]);
    expect(h.dispatched).not.toContain("b2");
  });

  it("blocks Persi self-control found on a later step's fresh look", async () => {
    const h = makeLoopHarness({
      looks: [SAFARI_LOOK, PERSI_LOOK],
      plans: [
        { replyText: "", actions: [scroll("a1", 10)], done: false },
        {
          replyText: "",
          actions: [{ id: "approve", kind: "click", x: 40, y: 40, label: "Approve" }],
          done: true,
        },
      ],
    });

    const outcome = await h.engine.handleUtterance("scroll and then press approve");

    expect(outcome.status).toBe("denied_approval");
    expect(outcome.replyText).toContain("Persi");
    expect(h.dispatched).toEqual(["a1"]);
    expect(h.approvals).toEqual([]);
  });

  it("blocks Persi live-state and secret-store targets inside step 2", async () => {
    const h = makeLoopHarness({
      plans: [
        { replyText: "", actions: [scroll("a1", 10)], done: false },
        {
          replyText: "",
          actions: [{ id: "t1", kind: "type_text", text: "open statev2.sqlite", label: "Path" }],
          done: true,
        },
      ],
    });

    const outcome = await h.engine.handleUtterance("scroll and then type the path");

    expect(outcome.status).toBe("denied_approval");
    expect(h.dispatched).toEqual(["a1"]);
  });

  it("gates compound requests per step: protected apps need a physical click", async () => {
    const transcript = "open Notes and then open System Settings";
    expect(parseInstantMacCommand(transcript, { isPartial: false, turnActive: false }).kind).toBe(
      "needs_planner",
    );
    const h = makeLoopHarness({
      plans: [
        {
          replyText: "",
          actions: [{ id: "notes", kind: "open_app", targetApp: "Notes" }],
          done: false,
        },
        {
          replyText: "",
          actions: [
            { id: "settings", kind: "open_app", targetApp: "System Settings" },
            { id: "term", kind: "open_app", targetApp: "Terminal" },
          ],
          done: true,
        },
      ],
      // Voice approval is never accepted, even when "approved".
      approve: () => ({ approved: true, method: "voice" }),
    });

    const outcome = await h.engine.handleUtterance(transcript);

    expect(outcome.status).toBe("denied_approval");
    expect(h.dispatched).toEqual(["notes"]);
    expect(h.approvals).toEqual(["settings"]);
  });

  it("never carries a step 1 physical-click approval into step 2", async () => {
    const h = makeLoopHarness({
      plans: [
        {
          replyText: "",
          actions: [{ id: "m1", kind: "send_message", text: "hi", label: "Send" }],
          done: false,
        },
        {
          replyText: "",
          actions: [{ id: "m2", kind: "send_message", text: "hi again", label: "Send" }],
          done: true,
        },
      ],
      approve: (action) =>
        action.id === "m1"
          ? { approved: true, method: "physical_click" }
          : { approved: false, method: "cancelled" },
    });

    const outcome = await h.engine.handleUtterance("send hi and then send hi again");

    expect(h.approvals).toEqual(["m1", "m2"]);
    expect(h.dispatched).toEqual(["m1"]);
    expect(outcome.status).toBe("denied_approval");
  });

  it("asks again for each confirm step even when both steps are approved", async () => {
    const h = makeLoopHarness({
      plans: [
        {
          replyText: "",
          actions: [{ id: "d1", kind: "delete_file", label: "a.txt" }],
          done: false,
        },
        {
          replyText: "Deleted.",
          actions: [{ id: "d2", kind: "delete_file", label: "b.txt" }],
          done: true,
        },
      ],
      approve: () => ({ approved: true, method: "physical_click" }),
    });

    const outcome = await h.engine.handleUtterance("delete a.txt and then b.txt");

    expect(outcome.status).toBe("completed_planned");
    expect(h.approvals).toEqual(["d1", "d2"]);
    expect(h.dispatched).toEqual(["d1", "d2"]);
  });

  it("returns a planner error from a later step with the earlier steps' actions", async () => {
    const h = makeLoopHarness({
      plans: [
        { replyText: "", actions: [scroll("a1", 10)], done: false },
        { replyText: "Planner unavailable (timeout).", actions: [], planError: "timeout" },
      ],
    });

    const outcome = await h.engine.handleUtterance("scroll through the whole article");

    expect(outcome.status).toBe("planner_error");
    expect(outcome.executedActionIds).toEqual(["a1"]);
  });
});
