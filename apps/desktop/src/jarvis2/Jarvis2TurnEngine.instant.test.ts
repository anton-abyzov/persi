import { describe, expect, it } from "vite-plus/test";
import type {
  Jarvis2NativeElementInfo,
  Jarvis2ProposedAction,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import { createMacHelperAdapter, type Jarvis2ScreenFingerprint } from "./Jarvis2HelperPipe.ts";
import {
  Jarvis2EngineLock,
  Jarvis2TurnEngine,
  type Jarvis2PhysicalApprovalResult,
  type Jarvis2TurnPlan,
  type Jarvis2TurnTimingDraft,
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
  readonly elementAtPoint?: (x: number, y: number) => Promise<Jarvis2NativeElementInfo | null>;
  readonly elementUnderPointer?: () => Promise<Jarvis2NativeElementInfo | null>;
}

function harness(options: HarnessOptions = {}) {
  let clock = 10_000;
  const ops: string[] = [];
  const executed: Jarvis2ProposedAction[] = [];
  const executeOptions: unknown[] = [];
  const approvals: Jarvis2ProposedAction[] = [];
  const planSignals: AbortSignal[] = [];
  const timings: Jarvis2TurnTimingDraft[] = [];
  // Fake timers: run by hand with `fireTimers`, never by the wall clock.
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  let front: Jarvis2ScreenFingerprint = SAFARI;
  const adapter = createMacHelperAdapter(
    {
      send: async (req) => {
        ops.push(req.op);
        if (req.op === "open_persi") {
          return { event: "response", id: req.id, ok: true, detail: "focused:Persi" };
        }
        if (req.op === "element_under_pointer") {
          // The pointer rests over the frontmost app unless a test says otherwise.
          return {
            event: "response",
            id: req.id,
            ok: true,
            detail: "ok",
            element: { role: "AXWebArea", ownerAppName: front.appName, ownerBundleId: front.bundleId },
          };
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
      ...(options.elementAtPoint !== undefined ? { elementAtPoint: options.elementAtPoint } : {}),
      ...(options.elementUnderPointer !== undefined
        ? { elementUnderPointer: options.elementUnderPointer }
        : {}),
      executeAction: async (action, opts) => {
        ops.push(`execute:${action.kind}`);
        executed.push(action);
        executeOptions.push(opts);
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
    onTurnTimings: (record) => {
      timings.push(record);
    },
    setTimer: (run, ms) => {
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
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
    executeOptions,
    approvals,
    planSignals,
    timings,
    timers,
    fireTimers: () => {
      for (const timer of timers.splice(0)) if (!timer.cancelled) timer.run();
    },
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

const CHROME: Jarvis2ScreenFingerprint = {
  bundleId: "com.google.Chrome",
  appName: "Google Chrome",
  windowTitle: "Example",
  screenHash: "c1",
};
const ONE_PASSWORD: Jarvis2ScreenFingerprint = {
  bundleId: "com.1password.1password",
  appName: "1Password",
  windowTitle: "Vault",
  screenHash: "k1",
};

/** A planner that parks until the test resolves it, and says when it was called. */
function parkedPlanner() {
  const plan = deferred<Jarvis2TurnPlan>();
  const planning = deferred<void>();
  return {
    plan,
    planning,
    requestPlan: () => {
      planning.resolve();
      return plan.promise;
    },
  };
}

describe("Jarvis 2 partial stop, corrections and post-approval checks", () => {
  it("a partial stop halts the turn but keeps the session for 'stop, I meant X'", async () => {
    const parked = parkedPlanner();
    const h = harness({ plan: parked.requestPlan });
    const first = h.engine.handleUtterance("summarize this page for me");
    await parked.planning.promise;

    const partial = await h.engine.handleUtterance("stop", { isPartial: true });
    expect(partial.status).toBe("halted_takeover");
    expect(h.planSignals[0]?.aborted).toBe(true);
    expect(h.ops).toContain("cancel_turn");
    expect(h.ops).not.toContain("halt");
    expect(h.engine.isStopped).toBe(false);
    expect(h.timers.map((t) => t.ms)).toEqual([2_000]);

    parked.plan.resolve({
      replyText: "late",
      actions: [{ id: "late", kind: "type_text", text: "should not run" }],
    });
    expect((await first).status).toBe("halted_takeover");

    const corrected = await h.engine.handleUtterance("stop, I meant scroll down");
    expect(corrected.status).toBe("completed_instant");
    expect(h.executed.map((a) => a.kind)).toEqual(["scroll"]);
    // The grace timer was cancelled by the correction: it never ends the session later.
    h.fireTimers();
    expect(h.engine.isStopped).toBe(false);
  });

  it("a partial stop cancels a pending approval; 'wait, I meant X' then runs X", async () => {
    const approvalAsked = deferred<void>();
    const h = harness({
      plan: async () => ({
        replyText: "",
        actions: [{ id: "close", kind: "hotkey", hotkey: "cmd+q" }],
      }),
      approval: (_action, signal) => {
        approvalAsked.resolve();
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve({ approved: false, method: "cancelled" }), {
            once: true,
          });
        });
      },
    });
    const first = h.engine.handleUtterance("quit this app for me");
    await approvalAsked.promise;
    await h.engine.handleUtterance("wait", { isPartial: true });
    expect((await first).status).toBe("halted_takeover");
    expect(h.engine.isStopped).toBe(false);
    expect((await h.engine.handleUtterance("wait, I meant scroll down")).status).toBe(
      "completed_instant",
    );
    expect(h.executed.map((a) => a.kind)).toEqual(["scroll"]);
  });

  it("the session ends on a final stop, on any other final, or when the grace runs out", async () => {
    for (const final of ["stop", "stop the music", null] as const) {
      const parked = parkedPlanner();
      const h = harness({ plan: parked.requestPlan });
      const first = h.engine.handleUtterance("summarize this page for me");
      await parked.planning.promise;
      await h.engine.handleUtterance("stop", { isPartial: true });
      expect(h.engine.isStopped).toBe(false);
      parked.plan.resolve({ replyText: "", actions: [] });
      await first;
      if (final === null) {
        h.fireTimers();
      } else {
        expect((await h.engine.handleUtterance(final)).status).toBe("halted_takeover");
      }
      expect(h.engine.isStopped).toBe(true);
      expect(h.ops).toContain("halt");
      expect(h.executed).toEqual([]);
    }
  });

  it("Stop and takeover still end the session at once, even during the grace", async () => {
    const parked = parkedPlanner();
    const h = harness({ plan: parked.requestPlan });
    const first = h.engine.handleUtterance("summarize this page for me");
    await parked.planning.promise;
    await h.engine.handleUtterance("stop", { isPartial: true });
    await h.engine.triggerTakeover("esc_double_tap");
    expect(h.engine.isStopped).toBe(true);
    parked.plan.resolve({ replyText: "", actions: [] });
    await first;
    expect((await h.engine.handleUtterance("stop, I meant scroll down")).status).toBe(
      "halted_takeover",
    );
    expect(h.executed).toEqual([]);
  });

  it("records one timing per corrected utterance, with its speech time", async () => {
    const h = harness();
    await h.engine.handleUtterance("stop, I meant scroll down", { speechMs: 420 });
    expect(h.timings).toHaveLength(1);
    expect(h.timings[0]?.speechMs).toBe(420);
    expect(h.timings[0]?.status).toBe("completed_instant");
  });

  it("a single-step plan stops after open_url and reports the rest as not run", async () => {
    // Before the fix the type_text ran in Chrome (or asked approval in 1Password), planned
    // against a screenshot that never showed either app.
    for (const opened of [CHROME, ONE_PASSWORD]) {
      const h = harness({
        plan: async () => ({
          replyText: "Done.",
          actions: [
            { id: "u", kind: "open_url", url: "https://example.com/" },
            { id: "t", kind: "type_text", text: "hello" },
          ],
        }),
        executeAction: async (action) => {
          if (action.kind === "open_url") h.setFront(opened);
          return { ok: true, detail: "ok" };
        },
      });
      const outcome = await h.engine.handleUtterance("open example dot com and type hello");
      expect(outcome.status).toBe("cancelled_screen_changed");
      expect(outcome.executedActionIds).toEqual(["u"]);
      expect(outcome.replyText).toBe(
        "Opened the link. The next step did not run because the screen changed; ask again to continue.",
      );
      expect(h.executed.map((a) => a.id)).toEqual(["u"]);
      expect(h.approvals).toEqual([]);
    }
  });

  it("open_url as the last action of a single-step plan completes normally", async () => {
    const h = harness({
      plan: async () => ({
        replyText: "Opened it.",
        actions: [{ id: "u", kind: "open_url", url: "https://example.com/" }],
      }),
      executeAction: async () => {
        h.setFront(CHROME);
        return { ok: true, detail: "ok" };
      },
    });
    const outcome = await h.engine.handleUtterance("open example dot com in the browser");
    expect(outcome.status).toBe("completed_planned");
    expect(outcome.executedActionIds).toEqual(["u"]);
  });

  it("helper sends approvedLocal only for a LAN open_url approved by a physical click", async () => {
    // A LAN address needs a physical click; a public https page is harmless_immediate.
    const approved = harness({
      plan: async () => ({
        replyText: "",
        actions: [{ id: "m", kind: "open_url", url: "http://192.168.1.20/" }],
      }),
      approval: async () => ({ approved: true, method: "physical_click" }),
    });
    expect((await approved.engine.handleUtterance("show the router admin screen please")).status).toBe(
      "completed_planned",
    );
    expect(approved.approvals.map((a) => a.id)).toEqual(["m"]);
    expect(approved.executeOptions).toEqual([{ approvedLocal: true }]);

    // mailto and a public address approved for its query never unlock local DNS answers.
    for (const url of ["mailto:team@example.com", "https://example.com/?q=secret"]) {
      const clicked = harness({
        plan: async () => ({ replyText: "", actions: [{ id: "q", kind: "open_url", url }] }),
        approval: async () => ({ approved: true, method: "physical_click" }),
      });
      expect((await clicked.engine.handleUtterance("write an email to the team")).status, url).toBe("completed_planned");
      expect(clicked.approvals.map((a) => a.id), url).toEqual(["q"]);
      expect(clicked.executeOptions, url).toEqual([undefined]);
    }

    const harmless = harness({
      plan: async () => ({
        replyText: "",
        actions: [{ id: "u", kind: "open_url", url: "https://example.com/" }],
      }),
    });
    expect((await harmless.engine.handleUtterance("open example dot com in the browser")).status).toBe(
      "completed_planned",
    );
    expect(harmless.approvals).toEqual([]);
    expect(harmless.executeOptions).toEqual([undefined]);

    // A voice "yes" is not a physical click: nothing runs, so nothing is marked approved.
    const voice = harness({
      plan: async () => ({
        replyText: "",
        actions: [{ id: "m", kind: "open_url", url: "mailto:team@example.com" }],
      }),
      approval: async () => ({ approved: true, method: "voice" }),
    });
    expect((await voice.engine.handleUtterance("write an email to the team")).status).toBe(
      "denied_approval",
    );
    expect(voice.executeOptions).toEqual([]);

    // Other approved actions never carry it either.
    const typed = harness({
      plan: async () => ({
        replyText: "",
        actions: [{ id: "k", kind: "hotkey", hotkey: "cmd+q" }],
      }),
      approval: async () => ({ approved: true, method: "physical_click" }),
    });
    await typed.engine.handleUtterance("quit this app for me now");
    expect(typed.approvals.map((a) => a.id)).toEqual(["k"]);
    expect(typed.executeOptions).toEqual([undefined]);
  });

  it("an approved click is cancelled when an unbundled app with the same button replaced it", async () => {
    const ok = { role: "AXButton", title: "OK", ownerAppName: "toolA", ownerBundleId: "" };
    let approved = false;
    const h = harness({
      plan: async () => ({
        replyText: "",
        actions: [{ id: "a", kind: "click", x: 10, y: 10, label: "OK", irreversibleHint: true }],
      }),
      elementAtPoint: async () => (approved ? { ...ok, ownerAppName: "toolB" } : ok),
      approval: async () => {
        approved = true;
        return { approved: true, method: "physical_click" };
      },
    });
    const outcome = await h.engine.handleUtterance("press the ok button for me");
    expect(h.approvals).toHaveLength(1);
    expect(outcome.status).toBe("cancelled_screen_changed");
    expect(h.executed).toEqual([]);
  });

  it("an approved click or drag is cancelled when the element under it changed", async () => {
    const button = { role: "AXButton", title: "Archive", ownerAppName: "Safari", ownerBundleId: "com.apple.Safari" };
    const swapped = { ...button, title: "Delete All" };
    for (const kind of ["click", "drag"] as const) {
      for (const changes of [false, true]) {
        let approved = false;
        const h = harness({
          plan: async () => ({
            replyText: "",
            actions: [
              kind === "click"
                ? { id: "a", kind, x: 10, y: 10, label: "Archive", irreversibleHint: true }
                : { id: "a", kind, x: 10, y: 10, toX: 200, toY: 200, irreversibleHint: true },
            ],
          }),
          // Only the end point changes for the drag; the click changes under its only point.
          elementAtPoint: async (x) =>
            approved && changes && (kind === "click" || x === 200) ? swapped : button,
          approval: async () => {
            approved = true;
            return { approved: true, method: "physical_click" };
          },
        });
        const outcome = await h.engine.handleUtterance("archive this message for me");
        expect(h.approvals).toHaveLength(1);
        if (changes) {
          expect(outcome.status).toBe("cancelled_screen_changed");
          expect(h.executed).toEqual([]);
        } else {
          expect(outcome.status).toBe("completed_planned");
          expect(h.executed.map((a) => a.id)).toEqual(["a"]);
        }
      }
    }
  });

  it("an approved pointer move is rechecked, and an unreadable target never counts as unchanged", async () => {
    const icon = { role: "AXDockItem", title: "Notes", ownerAppName: "Dock", ownerBundleId: "com.apple.dock" };
    const swapped = { ...icon, title: "Trash" };
    for (const after of ["same", "changed", "unreadable"] as const) {
      let approved = false;
      const h = harness({
        plan: async () => ({
          replyText: "",
          actions: [{ id: "m", kind: "move_pointer", x: 40, y: 900, irreversibleHint: true }],
        }),
        elementAtPoint: async () =>
          !approved || after === "same" ? icon : after === "changed" ? swapped : null,
        approval: async () => {
          approved = true;
          return { approved: true, method: "physical_click" };
        },
      });
      const outcome = await h.engine.handleUtterance("move the pointer to the notes icon");
      expect(h.approvals, after).toHaveLength(1);
      if (after === "same") {
        expect(outcome.status, after).toBe("completed_planned");
        expect(h.executed.map((a) => a.id), after).toEqual(["m"]);
      } else {
        expect(outcome.status, after).toBe("cancelled_screen_changed");
        expect(h.executed, after).toEqual([]);
      }
    }

    // Nothing read before or after approval is not proof the click target stayed the same.
    const blind = harness({
      plan: async () => ({
        replyText: "",
        actions: [{ id: "c", kind: "click", x: 10, y: 10, label: "Archive", irreversibleHint: true }],
      }),
      elementAtPoint: async () => null,
      approval: async () => ({ approved: true, method: "physical_click" }),
    });
    expect((await blind.engine.handleUtterance("archive this message for me")).status).toBe(
      "cancelled_screen_changed",
    );
    expect(blind.executed).toEqual([]);
  });

  it("classifies a scroll with the app under the pointer, not only the frontmost app", async () => {
    const persiUnder = { role: "AXGroup", ownerAppName: "Persi", ownerBundleId: "com.specweave.studio" };
    const vaultUnder = { role: "AXList", ownerAppName: "1Password", ownerBundleId: "com.1password.1password" };

    const instantPersi = harness({ elementUnderPointer: async () => persiUnder });
    expect((await instantPersi.engine.handleUtterance("scroll down")).status).toBe("denied_approval");
    expect(instantPersi.executed).toEqual([]);

    const instantVault = harness({ elementUnderPointer: async () => vaultUnder });
    expect((await instantVault.engine.handleUtterance("scroll down")).status).toBe("denied_approval");
    expect(instantVault.approvals.map((a) => a.kind)).toEqual(["scroll"]);
    expect(instantVault.executed).toEqual([]);

    const planned = harness({
      elementUnderPointer: async () => persiUnder,
      plan: async () => ({ replyText: "", actions: [{ id: "s", kind: "scroll", deltaY: -120 }] }),
    });
    expect((await planned.engine.handleUtterance("scroll down and read the next part")).status).toBe(
      "denied_approval",
    );
    expect(planned.executed).toEqual([]);

    const safariUnder = harness({
      elementUnderPointer: async () => ({ role: "AXWebArea", ownerAppName: "Safari", ownerBundleId: "com.apple.Safari" }),
    });
    expect((await safariUnder.engine.handleUtterance("scroll down")).status).toBe("completed_instant");
    expect(safariUnder.ops).toContain("execute:scroll");
  });

  it("cancels an approved scroll when the pointer moved off the classified app", async () => {
    // 1Password under the pointer asks for approval; the user's click moves the pointer onto
    // the approval panel (Persi). Before the fix the scroll was dispatched there.
    const vaultUnder = { role: "AXList", ownerAppName: "1Password", ownerBundleId: "com.1password.1password" };
    const panelUnder = { role: "AXButton", ownerAppName: "Persi", ownerBundleId: "com.specweave.studio" };
    for (const path of ["planned", "instant"] as const) {
      for (const moved of [true, false]) {
        let approvedYet = false;
        const h = harness({
          elementUnderPointer: async () => (approvedYet && moved ? panelUnder : vaultUnder),
          approval: async () => {
            approvedYet = true;
            return { approved: true, method: "physical_click" };
          },
          ...(path === "planned"
            ? {
                plan: async () => ({
                  replyText: "",
                  actions: [{ id: "s", kind: "scroll" as const, deltaY: -120 }],
                }),
              }
            : {}),
        });
        const outcome = await h.engine.handleUtterance(
          path === "planned" ? "scroll down and read the next part" : "scroll down",
        );
        expect(h.approvals.map((a) => a.kind), path).toEqual(["scroll"]);
        if (moved) {
          expect(outcome.status, path).toBe("cancelled_screen_changed");
          expect(outcome.replyText, path).toBe("Move the pointer back over 1Password and ask again.");
          expect(h.executed, path).toEqual([]);
          expect(h.ops, path).not.toContain("move_pointer");
        } else {
          expect(outcome.status, path).toBe(path === "planned" ? "completed_planned" : "completed_instant");
          expect(h.executed.map((a) => a.kind), path).toEqual(["scroll"]);
        }
      }
    }
  });

  it("a scroll fails closed when the app under the pointer cannot be read", async () => {
    const failing = async (): Promise<Jarvis2NativeElementInfo | null> => {
      throw new Error("helper_timeout");
    };
    const unread = async (): Promise<Jarvis2NativeElementInfo | null> => null;
    for (const elementUnderPointer of [failing, unread]) {
      // Planned: the scroll waits for a physical click and never runs without one.
      const planned = harness({
        elementUnderPointer,
        plan: async () => ({ replyText: "", actions: [{ id: "s", kind: "scroll", deltaY: -120 }] }),
      });
      const deniedPlanned = await planned.engine.handleUtterance("scroll down and read the next part");
      expect(deniedPlanned.status).toBe("denied_approval");
      expect(planned.approvals.map((a) => a.kind)).toEqual(["scroll"]);
      expect(planned.executed).toEqual([]);

      // Instant: the same, with no planner involved.
      const instant = harness({ elementUnderPointer });
      expect((await instant.engine.handleUtterance("scroll down")).status).toBe("denied_approval");
      expect(instant.approvals.map((a) => a.kind)).toEqual(["scroll"]);
      expect(instant.executed).toEqual([]);
    }

    // Persi in front still blocks outright.
    const persi = harness({
      elementUnderPointer: failing,
      plan: async () => ({ replyText: "", actions: [{ id: "s", kind: "scroll", deltaY: -120 }] }),
    });
    persi.setFront(PERSI);
    expect((await persi.engine.handleUtterance("scroll down and read the next part")).status).toBe(
      "denied_approval",
    );
    expect(persi.approvals).toEqual([]);
    expect(persi.executed).toEqual([]);
  });

  it("says Persi Jarvis when another turn is already running", async () => {
    const parked = parkedPlanner();
    const h = harness({ plan: parked.requestPlan });
    const first = h.engine.handleUtterance("summarize this page for me");
    await parked.planning.promise;
    const busy = await h.engine.handleUtterance("summarize that other page");
    expect(busy.status).toBe("busy");
    expect(busy.replyText).toBe("Another Persi Jarvis turn is already running.");
    parked.plan.resolve({ replyText: "", actions: [] });
    await first;
  });
});
