import { describe, expect, it } from "vite-plus/test";
import { JARVIS2_PLATFORM_MATRIX } from "@specweave-studio/shared/jarvis2/protocol";
import {
  classifyJarvis2Action,
  type Jarvis2NativeElementInfo,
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
  type Jarvis2TurnPlan,
  type Jarvis2TurnTimingDraft,
} from "./Jarvis2TurnEngine.ts";
import { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";

// The loop, gestures, Persi navigation and timings lanes meet in one turn engine. These tests
// check that each later loop step runs the new kinds through the same gate and stop checks.

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const FINDER_LOOK: Jarvis2ScreenLook = {
  bundleId: "com.apple.finder",
  appName: "Finder",
  windowTitle: "Documents",
  viewportWidth: 1512,
  viewportHeight: 982,
  axSummary: "",
  hasScreenshot: false,
  screenHash: "h1",
  layoutOrientation: null,
};

const FINDER_ELEMENT: Jarvis2NativeElementInfo = {
  role: "AXRow",
  title: "Report",
  ownerAppName: "Finder",
  ownerBundleId: "com.apple.finder",
};

const PERSI_ELEMENT: Jarvis2NativeElementInfo = {
  role: "AXGroup",
  title: "Threads",
  ownerAppName: "Persi",
  ownerBundleId: "com.specweave.studio",
};

const scroll = (id: string): Jarvis2ProposedAction => ({ id, kind: "scroll", deltaY: 10 });

function makeHarness(options: {
  readonly plans: readonly Jarvis2TurnPlan[];
  readonly elementAtPoint?: (
    x: number,
    y: number,
    ctx: { readonly setClock: (ms: number) => void },
  ) => Promise<Jarvis2NativeElementInfo | null> | Jarvis2NativeElementInfo | null;
  readonly loopMaxWallMs?: number;
}) {
  let clock = 0;
  const setClock = (ms: number) => {
    clock = ms;
  };
  const dispatched: string[] = [];
  const navigated: string[] = [];
  const timings: Jarvis2TurnTimingDraft[] = [];
  let planCalls = 0;

  const adapter: Jarvis2PlatformAdapter = {
    rollout: JARVIS2_PLATFORM_MATRIX.macos,
    openApp: async () => ({ ok: true, detail: "ok" }),
    captureLook: async () => FINDER_LOOK,
    elementAtPoint: async (x, y) =>
      options.elementAtPoint !== undefined
        ? await options.elementAtPoint(x, y, { setClock })
        : FINDER_ELEMENT,
    executeAction: async (action): Promise<Jarvis2ExecutionReceipt> => {
      dispatched.push(action.id);
      return { ok: true, detail: "ok" };
    },
    haltExecution: async () => {},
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
    homeDirectory: "/Users/tester",
    ...(options.loopMaxWallMs !== undefined
      ? { loopBudget: { maxWallMs: options.loopMaxWallMs } }
      : {}),
    onTurnTimings: (draft) => timings.push(draft),
    requestPlan: async () => {
      const plan = options.plans[Math.min(planCalls, options.plans.length - 1)]!;
      planCalls += 1;
      return plan;
    },
    awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    navigatePersi: async (destinationId) => {
      navigated.push(destinationId);
      return { ok: true, detail: "ok" };
    },
  });

  return { engine, dispatched, navigated, timings };
}

describe("Jarvis 2 combined lanes: loop steps with gestures, files and Persi navigation", () => {
  it("blocks a step 2 drag that ends in Persi and dispatches nothing from that step", async () => {
    const h = makeHarness({
      plans: [
        { replyText: "", actions: [scroll("a1")], done: false },
        {
          replyText: "",
          actions: [{ id: "d1", kind: "drag", x: 10, y: 10, toX: 400, toY: 300 }],
          done: true,
        },
      ],
      elementAtPoint: (x) => (x > 100 ? PERSI_ELEMENT : FINDER_ELEMENT),
    });

    const outcome = await h.engine.handleUtterance("scroll then drag the report over there");

    expect(outcome.status).toBe("denied_approval");
    expect(h.dispatched).toEqual(["a1"]);
  });

  it("halts while a step 2 gesture end lookup is in flight and never dispatches the drag", async () => {
    const endLookup = deferred<Jarvis2NativeElementInfo | null>();
    const endStarted = deferred<void>();
    const h = makeHarness({
      plans: [
        { replyText: "", actions: [scroll("a1")], done: false },
        {
          replyText: "",
          actions: [{ id: "d1", kind: "drag", x: 10, y: 10, toX: 400, toY: 300 }],
          done: true,
        },
      ],
      elementAtPoint: (x) => {
        if (x < 100) return FINDER_ELEMENT;
        endStarted.resolve();
        return endLookup.promise;
      },
    });

    const running = h.engine.handleUtterance("scroll then drag the report over there");
    await endStarted.promise;
    await h.engine.triggerTakeover("stop_button");
    endLookup.resolve(FINDER_ELEMENT);
    const outcome = await running;

    expect(outcome.status).toBe("halted_takeover");
    expect(h.dispatched).toEqual(["a1"]);
  });

  it("stops on the wall-time budget reached during a gesture lookup", async () => {
    const h = makeHarness({
      loopMaxWallMs: 1000,
      plans: [
        { replyText: "", actions: [scroll("a1")], done: false },
        {
          replyText: "",
          actions: [{ id: "m1", kind: "move_pointer", x: 50, y: 50 }],
          done: true,
        },
      ],
      elementAtPoint: (_x, _y, ctx) => {
        ctx.setClock(5000);
        return FINDER_ELEMENT;
      },
    });

    const outcome = await h.engine.handleUtterance("scroll then point at the report");

    expect(outcome.status).toBe("budget_exhausted");
    expect(outcome.budgetReason).toBe("wall_time");
    expect(h.dispatched).toEqual(["a1"]);
  });

  it("reclassifies open_path on a later step: outside home is blocked", async () => {
    const h = makeHarness({
      plans: [
        { replyText: "", actions: [scroll("a1")], done: false },
        {
          replyText: "",
          actions: [{ id: "p1", kind: "open_path", path: "/etc/hosts" }],
          done: true,
        },
      ],
    });

    const outcome = await h.engine.handleUtterance("scroll then open the hosts file");

    expect(outcome.status).toBe("denied_approval");
    expect(h.dispatched).toEqual(["a1"]);
  });

  it("runs navigate_persi from a later step, ends the turn there and records its timing", async () => {
    const h = makeHarness({
      plans: [
        { replyText: "", actions: [scroll("a1")], done: false },
        {
          replyText: "Opening routines.",
          actions: [
            { id: "n1", kind: "navigate_persi", destination: "settings.scheduled-tasks" },
            scroll("after"),
          ],
          done: true,
        },
      ],
    });

    const outcome = await h.engine.handleUtterance("scroll then open Persi routines");

    expect(outcome.status).toBe("completed_planned");
    expect(h.navigated).toEqual(["settings.scheduled-tasks"]);
    expect(h.dispatched).toEqual(["a1"]);
    const recorded = h.timings.at(-1)?.actions.find((a) => a.id === "n1");
    expect(recorded?.ok).toBe(true);
  });

  it("blocks navigate_persi carrying gesture, URL or path fields", () => {
    const base: Jarvis2ProposedAction = {
      id: "n",
      kind: "navigate_persi",
      destination: "settings.scheduled-tasks",
    };
    expect(classifyJarvis2Action(base).decision).toBe("harmless_immediate");
    for (const extra of [
      { toX: 1, toY: 1 },
      {
        points: [
          { x: 1, y: 1 },
          { x: 2, y: 2 },
        ],
      },
      { url: "https://example.com" },
      { path: "/Users/tester/Documents" },
    ]) {
      expect(classifyJarvis2Action({ ...base, ...extra }).decision, JSON.stringify(extra)).toBe(
        "blocked",
      );
    }
  });
});
