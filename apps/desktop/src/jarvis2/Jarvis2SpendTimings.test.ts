import {
  JARVIS2_SPEECH_INPUT_CATALOG,
  type Jarvis2SpeechInputId,
} from "@specweave-studio/shared/jarvis2/protocol";
import type { Jarvis2ProposedAction } from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeServerTurnResultToPlan,
  isJarvis2WiredSpeechInput,
  jarvis2ListenRequest,
} from "./Jarvis2DesktopService.ts";
import type { Jarvis2PlatformAdapter } from "./Jarvis2HelperPipe.ts";
import {
  Jarvis2EngineLock,
  Jarvis2TurnEngine,
  type Jarvis2TurnTimingDraft,
} from "./Jarvis2TurnEngine.ts";
import { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";

function quietVoice() {
  return new Jarvis2VoiceCoordinator({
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
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function fakeAdapter(
  executeAction: Jarvis2PlatformAdapter["executeAction"],
): Jarvis2PlatformAdapter {
  return {
    rollout: {
      platform: "macos",
      priorityRank: 1,
      status: "implemented_local",
      nativeHelperTarget: "test",
      summary: "test",
    },
    openApp: async () => ({ ok: true, detail: "opened" }),
    captureLook: async () => ({
      bundleId: "com.apple.TextEdit",
      appName: "TextEdit",
      windowTitle: "Secret Draft.txt",
      viewportWidth: 1000,
      viewportHeight: 800,
      axSummary: "text area with private words",
      hasScreenshot: true,
      screenshotBase64: "c2NyZWVu",
      screenHash: "h1",
      layoutOrientation: null,
    }),
    executeAction,
    haltExecution: async () => {},
  };
}

const PRIVATE_WORDS = [
  "Secret Draft",
  "private words",
  "c2NyZWVu",
  "TextEdit",
  "hello there",
  "Save button",
  "type my password",
];

describe("Jarvis 2 speech catalog truth", () => {
  it("marks usable exactly the speech inputs the Mac helper accepts", () => {
    for (const id of Object.keys(JARVIS2_SPEECH_INPUT_CATALOG) as Jarvis2SpeechInputId[]) {
      const entry = JARVIS2_SPEECH_INPUT_CATALOG[id];
      const wired = isJarvis2WiredSpeechInput(id);
      const listen = jarvis2ListenRequest(id, () => "/tmp/model-folder");
      expect(entry.desktopWired, id).toBe(wired);
      expect(listen.ok, id).toBe(wired);
      if (entry.status === "verified") expect(wired, id).toBe(true);
      if (!wired) expect(["unsupported", "unverified_unknown"], id).toContain(entry.status);
    }
    expect(JARVIS2_SPEECH_INPUT_CATALOG["openai-transcribe"].status).toBe("unsupported");
  });
});

describe("Jarvis 2 planner refusal on the spend cap", () => {
  it("speaks a plain Persi message and runs no action", () => {
    const plan = decodeServerTurnResultToPlan({ ok: false, error: "spend_cap_reached" });
    expect(plan.actions).toEqual([]);
    expect(plan.planError).toBe("spend_cap_reached");
    expect(plan.replyText).toContain("Persi Jarvis did not call");
    expect(plan.replyText).not.toContain("Studio");
  });

  it("speaks the server's own refusal, so an unpriced model is never told as a reached cap", () => {
    const reason =
      'Persi Jarvis did not call OpenAI API: it has no reviewed price for the model "gpt-x", so it cannot keep your spend cap.';
    const plan = decodeServerTurnResultToPlan({ ok: false, error: "unpriced_model", refusedReason: reason });
    expect(plan.replyText).toBe(reason);
    expect(plan.planError).toBe("unpriced_model");
    expect(plan.actions).toEqual([]);
    const zeroCap = decodeServerTurnResultToPlan({
      ok: false,
      error: "spend_cap_reached",
      refusedReason: "Persi Jarvis did not call OpenAI API: per-token planner calls are off because the monthly spend cap is $0.",
    });
    expect(zeroCap.replyText).toContain("$0");
  });
});

describe("Jarvis 2 stage timings", () => {
  it("records content-free per-step timings while every step is still reclassified", async () => {
    const executed: string[] = [];
    const approvals: string[] = [];
    const records: Jarvis2TurnTimingDraft[] = [];
    let clock = 1_000;
    const actions: Jarvis2ProposedAction[] = [
      { id: "s1", kind: "type_text", targetApp: "TextEdit", text: "hello there", label: "Body" },
      // An irreversible step: physical click only, never voice.
      { id: "s2", kind: "click", targetApp: "TextEdit", label: "Save button", irreversibleHint: true },
      // A step aimed at Persi itself: blocked before it runs.
      { id: "s3", kind: "click", targetApp: "Persi", label: "Approve" },
      { id: "s4", kind: "type_text", targetApp: "TextEdit", text: "type my password" },
    ];
    const engine = new Jarvis2TurnEngine({
      adapter: fakeAdapter(async (action) => {
        executed.push(action.id);
        clock += 7;
        return { ok: true, detail: "done" };
      }),
      voice: quietVoice(),
      lock: new Jarvis2EngineLock(),
      nowMs: () => (clock += 1),
      onTurnTimings: (record) => records.push(record),
      requestPlan: async () => {
        clock += 300;
        return { replyText: "Done.", actions };
      },
      awaitPhysicalApproval: async (action) => {
        approvals.push(action.id);
        return { approved: true, method: "physical_click" };
      },
    });

    const outcome = await engine.handleUtterance("write hello there and save", {
      isPartial: false,
      speechMs: 420,
    });

    expect(outcome.status).toBe("denied_approval");
    expect(executed).toEqual(["s1", "s2"]);
    expect(approvals).toEqual(["s2"]);
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record.status).toBe("denied_approval");
    expect(record.speechMs).toBe(420);
    expect(record.plannerMs).toBeGreaterThanOrEqual(300);
    expect(record.actions.map((a) => [a.id, a.kind, a.decision, a.ok])).toEqual([
      ["s1", "type_text", "harmless_immediate", true],
      ["s2", "click", "confirm_physical_click", true],
      ["s3", "click", "blocked", false],
    ]);
    expect(record.actions[0]!.executeMs).toBeGreaterThanOrEqual(7);
    const text = JSON.stringify(record);
    for (const word of PRIVATE_WORDS) expect(text).not.toContain(word);
  });

  it("refuses a voice approval for an irreversible step and still records the turn", async () => {
    const executed: string[] = [];
    const records: Jarvis2TurnTimingDraft[] = [];
    const engine = new Jarvis2TurnEngine({
      adapter: fakeAdapter(async (action) => {
        executed.push(action.id);
        return { ok: true, detail: "done" };
      }),
      voice: quietVoice(),
      lock: new Jarvis2EngineLock(),
      nowMs: () => 0,
      onTurnTimings: (record) => records.push(record),
      requestPlan: async () => ({
        replyText: "",
        actions: [{ id: "d1", kind: "delete_file", targetApp: "Finder", label: "Delete" }],
      }),
      awaitPhysicalApproval: async () => ({ approved: true, method: "voice" }),
    });
    const outcome = await engine.handleUtterance("delete it");
    expect(outcome.status).toBe("denied_approval");
    expect(executed).toEqual([]);
    expect(records[0]!.actions).toEqual([
      {
        id: "d1",
        kind: "delete_file",
        decision: "confirm_physical_click",
        ok: false,
        classifyMs: 0,
        executeMs: 0,
      },
    ]);
  });

  it("dispatches nothing more after a takeover lands while a step is in flight", async () => {
    const executed: string[] = [];
    const records: Jarvis2TurnTimingDraft[] = [];
    const firstStep = deferred<{ ok: boolean; detail: string }>();
    const engine = new Jarvis2TurnEngine({
      adapter: fakeAdapter(async (action) => {
        executed.push(action.id);
        if (action.id === "m1") return await firstStep.promise;
        return { ok: true, detail: "done" };
      }),
      voice: quietVoice(),
      lock: new Jarvis2EngineLock(),
      nowMs: () => 0,
      onTurnTimings: (record) => records.push(record),
      requestPlan: async () => ({
        replyText: "",
        actions: [
          { id: "m1", kind: "scroll", targetApp: "TextEdit", deltaY: 3 },
          { id: "m2", kind: "scroll", targetApp: "TextEdit", deltaY: 3 },
        ],
      }),
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });
    const turn = engine.handleUtterance("scroll down twice");
    while (executed.length === 0) await Promise.resolve();
    await engine.triggerTakeover("stop_button");
    firstStep.resolve({ ok: true, detail: "done" });
    const outcome = await turn;
    expect(outcome.status).toBe("halted_takeover");
    expect(executed).toEqual(["m1"]);
    expect(records[0]!.status).toBe("halted_takeover");
    expect(records[0]!.actions.map((a) => a.id)).toEqual(["m1"]);
  });

  it("keeps the turn result when the timing hook throws, and skips ignored filler", async () => {
    let calls = 0;
    const engine = new Jarvis2TurnEngine({
      adapter: fakeAdapter(async () => ({ ok: true, detail: "done" })),
      voice: quietVoice(),
      lock: new Jarvis2EngineLock(),
      nowMs: () => 0,
      speakReplies: false,
      onTurnTimings: () => {
        calls += 1;
        throw new Error("disk full");
      },
      requestPlan: async () => ({ replyText: "ok", actions: [] }),
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });
    const ignored = await engine.handleUtterance("um", { isPartial: true });
    expect(ignored.status).toBe("ignored");
    expect(calls).toBe(0);
    const outcome = await engine.handleUtterance("what is on screen");
    expect(outcome.status).toBe("completed_planned");
    expect(calls).toBe(1);
  });
});
