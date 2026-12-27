// @effect-diagnostics nodeBuiltinImport:off -- Reads native/jarvis2-control Swift source list in unit test.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { Jarvis2LayoutCache } from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import {
  createMacHelperAdapter,
  createPlatformAdapterForHost,
} from "./Jarvis2HelperPipe.ts";
import { JARVIS2_SWIFT_SOURCES, Jarvis2NativeProcess } from "./Jarvis2NativeProcess.ts";
import {
  Jarvis2EngineLock,
  Jarvis2TurnEngine,
  scaleClickActionToDisplayPoints,
} from "./Jarvis2TurnEngine.ts";
import { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";
import {
  createLiveControlGateLock,
  decodeServerTurnResultToPlan,
} from "./Jarvis2DesktopService.ts";
import { liveControlGate } from "../window/liveControlGate.ts";

function makeVoiceHarness() {
  const log: string[] = [];
  const coordinator = new Jarvis2VoiceCoordinator({
    transport: {
      startListening: async (engine) => {
        log.push(`mic:start:${engine}`);
      },
      stopListening: async () => {
        log.push("mic:stop");
      },
      speak: async (engine, text) => {
        log.push(`tts:speak:${engine}:${text}`);
      },
      stopSpeaking: async () => {
        log.push("tts:stop");
      },
    },
    speechEngine: "apple-speech",
    voiceOutput: "macos-avspeech",
    voiceName: null,
    halfDuplexEchoSafe: true,
  });
  return { coordinator, log };
}

describe("Jarvis 2 desktop turn engine, voice coordinator, and platform adapters", () => {
  it("opens Mac apps in 0 ms instant path without invoking the planner and mutes mic during TTS", async () => {
    const { coordinator, log } = makeVoiceHarness();
    await coordinator.startSession();
    let plannerCalled = false;

    const adapter = createMacHelperAdapter({
      send: async (req) => ({
        event: "response",
        id: req.id,
        ok: true,
        detail: `launched:${req.op === "open_app" ? req.appName : ""}`,
      }),
    });

    let clock = 1_000;
    const engine = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      nowMs: () => (clock += 5),
      requestPlan: async () => {
        plannerCalled = true;
        return { replyText: "unexpected", actions: [] };
      },
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });

    const outcome = await engine.handleUtterance("Open Notes");
    expect(plannerCalled).toBe(false);
    expect(outcome.status).toBe("completed_instant");
    expect(outcome.executedActionIds).toEqual(["instant-open-Notes"]);
    expect(log).toEqual([
      "mic:start:apple-speech",
      "mic:stop",
      "tts:speak:macos-avspeech:Opened Notes.",
      "mic:start:apple-speech",
    ]);
    expect(coordinator.state.mic).toBe("listening");
  });

  it("unwraps real server { action, safety }[] plan responses and executes scaled clicks end-to-end", async () => {
    const { coordinator } = makeVoiceHarness();
    const executedActions: Array<{ id: string; x?: number | undefined; y?: number | undefined }> = [];

    const adapter = createMacHelperAdapter(
      {
        send: async (req) => ({ event: "response", id: req.id, ok: true, detail: "ok" }),
      },
      {
        captureLook: async () => ({
          bundleId: "org.blenderfoundation.blender",
          appName: "Blender",
          windowTitle: "Scene.blend",
          viewportWidth: 1512,
          viewportHeight: 982,
          displayOriginX: 100,
          displayOriginY: 20,
          imageWidth: 1280,
          imageHeight: 831,
          axSummary: "AXButton Add Cube",
          hasScreenshot: true,
          screenHash: "hash1111",
          layoutOrientation: null,
        }),
        screenFingerprint: async () => ({
          bundleId: "org.blenderfoundation.blender",
          appName: "Blender",
          windowTitle: "Scene.blend",
          screenHash: "hash1111",
        }),
        elementAtPoint: async () => "Add Cube",
        executeAction: async (action) => {
          executedActions.push({ id: action.id, x: action.x, y: action.y });
          return { ok: true, detail: "clicked" };
        },
      },
    );

    const serverWireResponse = {
      ok: true as const,
      value: {
        ok: true,
        replyText: "Clicking Add Cube.",
        actions: [
          {
            action: { id: "click-1", kind: "click", x: 640, y: 415.5, label: "Add Cube" },
            safety: {
              decision: "harmless_immediate",
              reason: "Reversible UI click.",
              voiceApprovalAllowed: true,
            },
          },
        ],
      },
    };

    const engine = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      nowMs: () => 5_000,
      requestPlan: async () => decodeServerTurnResultToPlan(serverWireResponse),
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });

    const outcome = await engine.handleUtterance("Click Add Cube in Blender");
    expect(outcome.status).toBe("completed_planned");
    expect(outcome.executedActionIds).toEqual(["click-1"]);
    // 100 + (640 * 1512 / 1280) = 856, 20 + (415.5 * 982 / 831) = 511
    expect(executedActions).toEqual([{ id: "click-1", x: 856, y: 511 }]);

    // Direct scaling helper check.
    const scaled = scaleClickActionToDisplayPoints(
      { id: "s1", kind: "click", x: 640, y: 415.5, label: "Add" },
      {
        viewportWidth: 1512,
        viewportHeight: 982,
        displayOriginX: 100,
        displayOriginY: 20,
        imageWidth: 1280,
        imageHeight: 831,
      },
    );
    expect(scaled).toMatchObject({ x: 856, y: 511 });
  });

  it("caches unfamiliar app visual layouts across turns and enforces physical-click approval", async () => {
    const { coordinator } = makeVoiceHarness();
    const cache = new Jarvis2LayoutCache({ ttlMs: 60_000 });
    const executed: string[] = [];

    const adapter = createMacHelperAdapter(
      {
        send: async (req) => ({ event: "response", id: req.id, ok: true, detail: "ok" }),
      },
      {
        captureLook: async () => ({
          bundleId: "org.blenderfoundation.blender",
          appName: "Blender",
          windowTitle: "Scene.blend",
          viewportWidth: 1512,
          viewportHeight: 982,
          axSummary: "custom OpenGL viewport",
          hasScreenshot: true,
          screenHash: "blender-1",
          layoutOrientation: null,
        }),
        screenFingerprint: async () => ({
          bundleId: "org.blenderfoundation.blender",
          appName: "Blender",
          windowTitle: "Scene.blend",
          screenHash: "blender-1",
        }),
        elementAtPoint: async () => "Add Cube",
        executeAction: async (action) => {
          executed.push(action.id);
          return { ok: true, detail: "done" };
        },
      },
    );

    let clock = 5_000;
    let approvalMethod: "physical_click" | "voice" = "voice";
    const engine = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      layoutCache: cache,
      nowMs: () => (clock += 10),
      requestPlan: async ({ cachedLayout }) => ({
        replyText: cachedLayout === null ? "Learned Blender layout and added cube." : "Moved cube.",
        actions:
          cachedLayout === null
            ? [{ id: "step-1", kind: "click", targetApp: "Blender", label: "Add Cube" }]
            : [{ id: "step-2", kind: "delete_file", targetApp: "Finder", label: "Delete" }],
        discoveredLayout:
          cachedLayout === null
            ? {
                bundleId: "org.blenderfoundation.blender",
                appName: "Blender",
                windowTitle: "Scene.blend",
                viewportWidth: 1512,
                viewportHeight: 982,
                regions: [{ zone: "canvas", label: "3D Viewport", x: 0, y: 60, width: 1100, height: 800 }],
                summary: "Blender 3D Viewport + Properties sidebar",
                capturedAtMs: 5_010,
              }
            : undefined,
      }),
      awaitPhysicalApproval: async () => ({ approved: true, method: approvalMethod }),
    });

    const first = await engine.handleUtterance("Open Blender and add a cube");
    expect(first.status).toBe("completed_planned");
    expect(first.usedLayoutCache).toBe(false);
    expect(executed).toEqual(["step-1"]);

    // Second turn reuses cached layout, then pauses and REJECTS voice-only approval on delete.
    const second = await engine.handleUtterance("Delete the temporary render");
    expect(second.usedLayoutCache).toBe(true);
    expect(second.status).toBe("denied_approval");
    expect(executed).toEqual(["step-1"]);

    // Physical click approval succeeds.
    approvalMethod = "physical_click";
    const third = await engine.handleUtterance("Delete the temporary render");
    expect(third.status).toBe("completed_planned");
    expect(executed).toEqual(["step-1", "step-2"]);
  });

  it("aborts in-flight planner turns on Stop, blocks concurrent overlapping turns, and never respawns stopped helper", async () => {
    const { coordinator } = makeVoiceHarness();
    const lock = new Jarvis2EngineLock();
    const adapter = createMacHelperAdapter(
      {
        send: async (req) => ({ event: "response", id: req.id, ok: true, detail: "ok" }),
      },
      {
        captureLook: async () => ({
          bundleId: "com.apple.Notes",
          appName: "Notes",
          windowTitle: "Note 1",
          viewportWidth: 1440,
          viewportHeight: 900,
          axSummary: "",
          hasScreenshot: true,
          screenHash: "notes-1",
          layoutOrientation: null,
        }),
      },
    );

    const plannerRef: { signal: AbortSignal | null; release: (() => void) | null } = {
      signal: null,
      release: null,
    };
    let markPlannerStarted: (() => void) | null = null;
    const plannerStarted = new Promise<void>((resolve) => {
      markPlannerStarted = resolve;
    });
    const engine = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock,
      nowMs: () => 1_000,
      requestPlan: async ({ signal }) => {
        plannerRef.signal = signal;
        markPlannerStarted?.();
        await new Promise<void>((resolve) => {
          plannerRef.release = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          replyText: "should not speak",
          actions: [{ id: "never-run", kind: "click", targetApp: "Notes", label: "New" }],
        };
      },
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });

    const firstPromise = engine.handleUtterance("Create a new note in Notes");
    await plannerStarted;

    // Concurrent second turn while first is in flight returns busy immediately.
    const second = await engine.handleUtterance("Click another button");
    expect(second.status).toBe("busy");

    // Trigger takeover (Stop): aborts in-flight AbortSignal immediately.
    await engine.triggerTakeover("stop_button");
    expect(plannerRef.signal?.aborted).toBe(true);
    plannerRef.release?.();

    const halted = await firstPromise;
    expect(halted.status).toBe("halted_takeover");
    expect(halted.executedActionIds).toEqual([]);

    // Stopped Jarvis2NativeProcess refuses to respawn on subsequent sends.
    const proc = new Jarvis2NativeProcess("/nonexistent/binary");
    await proc.stop();
    expect(await proc.send({ id: "after-stop", op: "ping" })).toEqual({
      event: "response",
      id: "after-stop",
      ok: false,
      detail: "native_helper_stopped",
    });
    expect(proc.running).toBe(false);
  });

  it("stops batch fail-fast when focus_app fails and honors planner-direct + speakReplies: false", async () => {
    const { coordinator, log } = makeVoiceHarness();
    const executed: string[] = [];

    const adapter = createMacHelperAdapter(
      {
        send: async (req) => ({ event: "response", id: req.id, ok: true, detail: "ok" }),
      },
      {
        captureLook: async () => ({
          bundleId: "com.apple.Notes",
          appName: "Notes",
          windowTitle: "Draft",
          viewportWidth: 1440,
          viewportHeight: 900,
          axSummary: "",
          hasScreenshot: true,
          screenHash: "notes-failfast",
          layoutOrientation: null,
        }),
        screenFingerprint: async () => ({
          bundleId: "com.apple.Notes",
          appName: "Notes",
          windowTitle: "Draft",
          screenHash: "notes-failfast",
        }),
        executeAction: async (action) => {
          executed.push(action.id);
          if (action.kind === "focus_app") {
            return { ok: false, detail: "app_not_running" };
          }
          return { ok: true, detail: "ok" };
        },
      },
    );

    let plannerCalls = 0;
    const engine = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      textParser: "planner-direct",
      speakReplies: false,
      nowMs: () => 2_000,
      requestPlan: async () => {
        plannerCalls++;
        return {
          replyText: "Focused and typed.",
          actions: [
            { id: "focus-1", kind: "focus_app", targetApp: "MissingApp" },
            { id: "type-2", kind: "type_text", targetApp: "MissingApp", text: "must not run" },
          ],
        };
      },
      awaitPhysicalApproval: async () => ({ approved: true, method: "physical_click" }),
    });

    // Even "Open Notes" routes to planner when textParser is planner-direct!
    const outcome = await engine.handleUtterance("Open Notes");
    expect(plannerCalls).toBe(1);
    expect(outcome.status).toBe("action_failed");
    expect(executed).toEqual(["focus-1"]);
    // speakReplies: false suppressed TTS.
    expect(log.some((entry) => entry.startsWith("tts:speak:"))).toBe(false);
  });

  it("cancels remaining actions on screen change using cancelTurn (not haltExecution) and treats null fingerprint as changed", async () => {
    const { coordinator } = makeVoiceHarness();
    const sentOps: string[] = [];
    const executed: string[] = [];
    let currentWindow: {
      bundleId: string;
      appName: string;
      windowTitle: string;
      screenHash: string;
    } | null = {
      bundleId: "com.apple.Notes",
      appName: "Notes",
      windowTitle: "Draft 1",
      screenHash: "aaaa1111",
    };

    const adapter = createMacHelperAdapter(
      {
        send: async (req) => {
          sentOps.push(req.op);
          return { event: "response", id: req.id, ok: true, detail: "ok" };
        },
      },
      {
        captureLook: async () => ({
          bundleId: "com.apple.Notes",
          appName: "Notes",
          windowTitle: "Draft 1",
          viewportWidth: 1440,
          viewportHeight: 900,
          axSummary: "AXTextArea",
          hasScreenshot: true,
          screenHash: "aaaa1111-img9999",
          layoutOrientation: null,
        }),
        screenFingerprint: async () => currentWindow,
        executeAction: async (action) => {
          executed.push(action.id);
          return { ok: true, detail: "done" };
        },
      },
    );

    const engine = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      nowMs: () => 2_000,
      requestPlan: async () => {
        // Null fingerprint (e.g. helper could not verify window) must fail closed as screen changed.
        currentWindow = null;
        return {
          replyText: "Typed note.",
          actions: [{ id: "type-1", kind: "type_text", targetApp: "Notes", text: "secret" }],
        };
      },
      awaitPhysicalApproval: async () => ({ approved: true, method: "physical_click" }),
    });

    const outcome = await engine.handleUtterance("Write a note");
    expect(outcome.status).toBe("cancelled_screen_changed");
    expect(outcome.executedActionIds).toEqual([]);
    expect(executed).toEqual([]);
    expect(sentOps).toContain("cancel_turn");
    expect(sentOps).not.toContain("halt_execution");
  });

  it("supports swapping speech and output voice engines and reports Windows/Linux rollout stubs", async () => {
    const { coordinator, log } = makeVoiceHarness();
    await coordinator.startSession();
    await coordinator.replaceEngines({
      speechEngine: "parakeet-local",
      voiceOutput: "elevenlabs-tts",
      voiceName: "Sarah",
    });
    await coordinator.speakReply("Ready.");
    expect(log).toContain("mic:start:parakeet-local");
    expect(log).toContain("tts:speak:elevenlabs-tts:Ready.");

    const win = createPlatformAdapterForHost("win32");
    const linux = createPlatformAdapterForHost("linux");
    expect(win.rollout).toMatchObject({ platform: "windows", priorityRank: 2, status: "planned_next" });
    expect(linux.rollout).toMatchObject({
      platform: "linux",
      priorityRank: 3,
      status: "planned_after_windows",
    });
    expect((await win.openApp("Notepad")).ok).toBe(false);
    expect((await linux.openApp("Files")).ok).toBe(false);
  });

  it("enforces owned session leases on real liveControlGate and exposes voiceAgentRunning", async () => {
    const gateLock = createLiveControlGateLock();
    try {
      // Old Jarvis holding the gate blocks Jarvis 2.
      expect(liveControlGate.begin("agent")).toBe(true);
      expect(liveControlGate.voiceAgentRunning).toBe(true);
      expect(gateLock.acquireLease("jarvis2")).toBeNull();
      expect(gateLock.currentOwner).toBe("legacy");
      liveControlGate.end();
      expect(liveControlGate.voiceAgentRunning).toBe(false);

      // Session 1 acquires lease.
      const lease1 = gateLock.acquireLease("jarvis2");
      expect(lease1).not.toBeNull();
      expect(liveControlGate.jarvis2Running).toBe(true);
      expect(liveControlGate.voiceAgentRunning).toBe(true);
      expect(liveControlGate.begin("agent")).toBe(false);
      expect(liveControlGate.admitViewer()).toBeNull();
      await expect(liveControlGate.withAgent(async () => "nope")).rejects.toThrow("Stop Jarvis 2");

      // Release session 1, start session 2, then call stale lease1.release() -> session 2 stays held!
      lease1!.release();
      expect(liveControlGate.jarvis2Running).toBe(false);
      const lease2 = gateLock.acquireLease("jarvis2");
      expect(lease2).not.toBeNull();
      lease1!.release();
      expect(liveControlGate.jarvis2Running).toBe(true);

      lease2!.release();
      expect(liveControlGate.jarvis2Running).toBe(false);
    } finally {
      gateLock.releaseAll();
      if (liveControlGate.active) liveControlGate.end();
    }
  });

  it("keeps JARVIS2_SWIFT_SOURCES in sync with every Swift source file in native/jarvis2-control", () => {
    const nativeDir = NodePath.resolve(import.meta.dirname, "../../../../native/jarvis2-control");
    const diskSwiftFiles = NodeFS.readdirSync(nativeDir)
      .filter((name) => name.endsWith(".swift"))
      .sort();
    expect([...JARVIS2_SWIFT_SOURCES].sort()).toEqual(diskSwiftFiles);
  });
});
