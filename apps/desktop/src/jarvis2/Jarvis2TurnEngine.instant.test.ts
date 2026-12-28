import { describe, expect, it } from "vite-plus/test";
import type { Jarvis2ProposedAction } from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import { createMacHelperAdapter, type Jarvis2ScreenFingerprint } from "./Jarvis2HelperPipe.ts";
import {
  Jarvis2EngineLock,
  Jarvis2TurnEngine,
  type Jarvis2PhysicalApprovalResult,
  type Jarvis2TurnPlan,
} from "./Jarvis2TurnEngine.ts";
import { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const SAFARI: Jarvis2ScreenFingerprint = {
  bundleId: "com.apple.Safari",
  appName: "Safari",
  windowTitle: "Start",
  screenHash: "h1",
};
const PERSI: Jarvis2ScreenFingerprint = {
  bundleId: "com.specweave.studio",
  appName: "Persi",
  windowTitle: "Persi",
  screenHash: "p1",
};

interface HarnessOptions {
  readonly frontmost?: () => Promise<Jarvis2ScreenFingerprint | null>;
  readonly plan?: (signal: AbortSignal) => Promise<Jarvis2TurnPlan>;
  readonly approval?: (
    action: Jarvis2ProposedAction,
    signal: AbortSignal,
  ) => Promise<Jarvis2PhysicalApprovalResult>;
  readonly executeAction?: (
    action: Jarvis2ProposedAction,
  ) => Promise<{ ok: boolean; detail: string }>;
}

function harness(options: HarnessOptions = {}) {
  let clock = 10_000;
  const ops: string[] = [];
  const executed: Jarvis2ProposedAction[] = [];
  const approvals: Jarvis2ProposedAction[] = [];
  const planSignals: AbortSignal[] = [];
  let front: Jarvis2ScreenFingerprint = SAFARI;
  const adapter = createMacHelperAdapter(
    {
      send: async (req) => {
        ops.push(req.op);
        if (req.op === "open_persi") {
          return { event: "response", id: req.id, ok: true, detail: "focused:Persi" };
        }
        return { event: "response", id: req.id, ok: true, detail: "ok" };
      },
    },
    {
      captureLook: async () => {
        ops.push("capture_look");
        return {
          bundleId: front.bundleId,
          appName: front.appName,
          windowTitle: front.windowTitle,
          viewportWidth: 1512,
          viewportHeight: 982,
          axSummary: "",
          hasScreenshot: false,
          screenHash: front.screenHash,
          layoutOrientation: null,
        };
      },
      screenFingerprint: options.frontmost ?? (async () => front),
      executeAction: async (action) => {
        ops.push(`execute:${action.kind}`);
        executed.push(action);
        return options.executeAction ? options.executeAction(action) : { ok: true, detail: "ok" };
      },
    },
  );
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
    requestPlan: async ({ signal }) => {
      planSignals.push(signal);
      return options.plan ? options.plan(signal) : { replyText: "Planned.", actions: [] };
    },
    awaitPhysicalApproval: async (action, _reason, signal) => {
      approvals.push(action);
      return options.approval
        ? options.approval(action, signal)
        : { approved: false, method: "cancelled" };
    },
  });
  return {
    engine,
    ops,
    executed,
    approvals,
    planSignals,
    advance: (ms: number) => {
      clock += ms;
    },
    setFront: (fp: Jarvis2ScreenFingerprint) => {
      front = fp;
    },
  };
}

describe("Jarvis 2 instant steps in the turn engine", () => {
  it("runs scroll, browser and type steps at once with no planner or screenshot", async () => {
    const h = harness();
    const scrolled = await h.engine.handleUtterance("scroll down 3");
    expect(scrolled.status).toBe("completed_instant");
    expect(h.executed[0]).toMatchObject({ kind: "scroll", deltaX: 0, deltaY: -360 });
    const reloaded = await h.engine.handleUtterance("reload the page");
    expect(reloaded.status).toBe("completed_instant");
    expect(h.executed[1]).toMatchObject({ kind: "hotkey", hotkey: "cmd+r" });
    const typed = await h.engine.handleUtterance("type hello world");
    expect(typed.status).toBe("completed_instant");
    expect(h.executed[2]).toMatchObject({ kind: "type_text", text: "hello world" });
    expect(h.planSignals).toHaveLength(0);
    expect(h.ops).not.toContain("capture_look");
  });

  it("classifies every instant step with the real frontmost app", async () => {
    // Persi in front: typing, pressing and scrolling are blocked before any dispatch.
    const persi = harness();
    persi.setFront(PERSI);
    for (const said of ["type yes", "press escape", "scroll down", "reload"]) {
      const outcome = await persi.engine.handleUtterance(said);
      expect(outcome.status, said).toBe("denied_approval");
      expect(outcome.replyText).toBe(
        "Actions targeting Persi's own windows or approval controls are blocked.",
      );
    }
    expect(persi.executed).toEqual([]);
    expect(persi.approvals).toEqual([]);

    // A frontmost app that cannot be read means no action at all.
    const blind = harness({ frontmost: async () => null });
    expect((await blind.engine.handleUtterance("scroll down")).status).toBe(
      "cancelled_screen_changed",
    );
    expect(blind.executed).toEqual([]);

    // "switch to Persi" keeps the installed-Persi rule; a lookalike is blocked with no helper step.
    const switching = harness();
    const toPersi = await switching.engine.handleUtterance("switch to Persi");
    expect(toPersi.replyText).toBe("Opened Persi.");
    expect(switching.ops).toEqual(["open_persi"]);
    const toLookalike = await switching.engine.handleUtterance("switch to Persi Dev");
    expect(toLookalike.status).toBe("denied_approval");
    expect(switching.ops).toEqual(["open_persi"]);
  });

  it("asks for a physical click for terminals and close-tab, and never accepts voice", async () => {
    const voiceOnly = harness({ approval: async () => ({ approved: true, method: "voice" }) });
    const denied = await voiceOnly.engine.handleUtterance("switch to Terminal");
    expect(denied.status).toBe("denied_approval");
    expect(voiceOnly.approvals.map((a) => a.kind)).toEqual(["focus_app"]);
    expect(voiceOnly.executed).toEqual([]);

    const physical = harness({
      approval: async () => ({ approved: true, method: "physical_click" }),
    });
    expect((await physical.engine.handleUtterance("switch to Terminal")).status).toBe(
      "completed_instant",
    );
    expect(physical.executed[0]).toMatchObject({ kind: "focus_app", targetApp: "Terminal" });
    expect((await physical.engine.handleUtterance("close tab")).status).toBe("completed_instant");
    expect(physical.approvals.map((a) => a.hotkey ?? a.kind)).toEqual(["focus_app", "cmd+w"]);
    // An approved step is never repeated: "repeat that" finds nothing and asks for nothing.
    const repeat = await physical.engine.handleUtterance("repeat that");
    expect(repeat.status).toBe("ignored");
    expect(physical.approvals).toHaveLength(2);
    expect(physical.executed).toHaveLength(2);
  });

  it("repeats only the last harmless instant step, within 60 seconds", async () => {
    const h = harness({ plan: async () => ({ replyText: "ok", actions: [] }) });
    await h.engine.handleUtterance("scroll down 2");
    h.advance(59_000);
    const again = await h.engine.handleUtterance("repeat that");
    expect(again.status).toBe("completed_instant");
    expect(h.executed.map((a) => a.deltaY)).toEqual([-240, -240]);

    // Too late.
    h.advance(60_001);
    expect((await h.engine.handleUtterance("again")).status).toBe("ignored");
    expect(h.executed).toHaveLength(2);

    // A planner turn in between: "repeat that" never repeats an older instant step.
    await h.engine.handleUtterance("scroll up");
    await h.engine.handleUtterance("summarize this page for me");
    expect(h.planSignals).toHaveLength(1);
    expect((await h.engine.handleUtterance("repeat that")).status).toBe("ignored");
    expect(h.executed).toHaveLength(3);

    // The repeat is classified again: Persi now in front blocks it.
    await h.engine.handleUtterance("scroll up");
    h.setFront(PERSI);
    expect((await h.engine.handleUtterance("repeat that")).status).toBe("denied_approval");
    expect(h.executed).toHaveLength(4);
  });

  it("re-checks stop and abort after every await before an instant step dispatches", async () => {
    // Stop while the frontmost app is being read.
    const gate = deferred<Jarvis2ScreenFingerprint | null>();
    const reading = harness({ frontmost: () => gate.promise });
    const pending = reading.engine.handleUtterance("scroll down");
    await reading.engine.handleUtterance("stop", { isPartial: true });
    gate.resolve(SAFARI);
    expect((await pending).status).toBe("halted_takeover");
    expect(reading.executed).toEqual([]);

    // Stop while a physical approval is pending: the approved step still never runs.
    const approval = deferred<Jarvis2PhysicalApprovalResult>();
    const asked = deferred<void>();
    const seen: AbortSignal[] = [];
    const approving = harness({
      approval: (_a, signal) => {
        seen.push(signal);
        asked.resolve();
        return approval.promise;
      },
    });
    const waiting = approving.engine.handleUtterance("close tab");
    await asked.promise;
    await approving.engine.triggerTakeover("stop_button");
    expect(seen[0]?.aborted).toBe(true);
    approval.resolve({ approved: true, method: "physical_click" });
    expect((await waiting).status).toBe("halted_takeover");
    expect(approving.executed).toEqual([]);

    // After a stop the session stays stopped for every instant kind.
    for (const said of ["scroll down", "switch to Safari", "type hi", "repeat that"]) {
      expect((await approving.engine.handleUtterance(said)).status, said).toBe("halted_takeover");
    }
    expect(approving.executed).toEqual([]);
  });

  it("never acts on partial transcripts", async () => {
    const h = harness();
    for (const said of ["scroll down", "type hello", "switch to Safari", "press command r"]) {
      expect((await h.engine.handleUtterance(said, { isPartial: true })).status).toBe("ignored");
    }
    expect(h.ops).toEqual([]);
  });

  it("sends compound requests to the planner and reclassifies each planned step", async () => {
    const h = harness({
      plan: async () => ({
        replyText: "Done.",
        actions: [
          { id: "s1", kind: "scroll", deltaX: 0, deltaY: -360 },
          { id: "s2", kind: "click", x: 10, y: 10, label: "Send" },
        ],
      }),
    });
    const outcome = await h.engine.handleUtterance("scroll down and click send");
    expect(h.planSignals).toHaveLength(1);
    expect(outcome.status).toBe("denied_approval");
    expect(outcome.executedActionIds).toEqual(["s1"]);
    expect(h.approvals.map((a) => a.id)).toEqual(["s2"]);
  });

  it("'stop, I meant X' stops the running turn, keeps the session, then runs X", async () => {
    const plan = deferred<Jarvis2TurnPlan>();
    const planning = deferred<void>();
    const h = harness({
      plan: () => {
        planning.resolve();
        return plan.promise;
      },
    });
    const first = h.engine.handleUtterance("summarize this page for me");
    await planning.promise;
    expect(h.planSignals).toHaveLength(1);

    const aborted = new Promise<void>((resolve) => {
      h.planSignals[0]?.addEventListener("abort", () => resolve(), { once: true });
    });
    const corrected = h.engine.handleUtterance("stop, I meant scroll down");
    await aborted;
    expect(h.planSignals[0]?.aborted).toBe(true);
    // The stopped turn's late plan never runs, and the correction waits for it to settle.
    expect(h.executed).toEqual([]);
    plan.resolve({
      replyText: "late",
      actions: [{ id: "late", kind: "type_text", text: "should not run" }],
    });
    expect((await first).status).toBe("halted_takeover");
    const outcome = await corrected;
    expect(outcome.status).toBe("completed_instant");
    expect(h.executed.map((a) => a.kind)).toEqual(["scroll"]);
    expect(h.engine.isStopped).toBe(false);
    expect(h.ops).toContain("cancel_turn");

    // The correction is classified like any request: Persi in front blocks it.
    h.setFront(PERSI);
    expect((await h.engine.handleUtterance("never mind, I meant type yes")).status).toBe(
      "denied_approval",
    );
    expect(h.executed).toHaveLength(1);

    // A full stop while the correction waits for the stopped turn wins: the correction never runs.
    const slowPlan = deferred<Jarvis2TurnPlan>();
    const slowPlanning = deferred<void>();
    const racing = harness({
      plan: () => {
        slowPlanning.resolve();
        return slowPlan.promise;
      },
    });
    const racingTurn = racing.engine.handleUtterance("summarize this page for me");
    await slowPlanning.promise;
    const racingCorrection = racing.engine.handleUtterance("wait, I meant scroll down");
    await racing.engine.triggerTakeover("stop_button");
    slowPlan.resolve({ replyText: "late", actions: [] });
    await racingTurn;
    expect((await racingCorrection).status).toBe("halted_takeover");
    expect(racing.executed).toEqual([]);

    // After a full stop a correction cannot revive the session.
    await h.engine.handleUtterance("stop");
    h.setFront(SAFARI);
    expect((await h.engine.handleUtterance("stop, I meant scroll down")).status).toBe(
      "halted_takeover",
    );
    expect(h.executed).toHaveLength(1);
  });
});
