import { describe, expect, it } from "vite-plus/test";
import { Jarvis2LayoutCache } from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import {
  createMacHelperAdapter,
  createPlatformAdapterForHost,
} from "./Jarvis2HelperPipe.ts";
import { Jarvis2EngineLock, Jarvis2TurnEngine } from "./Jarvis2TurnEngine.ts";
import { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";
import { createLiveControlGateLock } from "./Jarvis2DesktopService.ts";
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
          layoutOrientation: null,
        }),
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

  it("halts immediately on Esc-Esc takeover and prevents lock collision with legacy Jarvis", async () => {
    const { coordinator, log } = makeVoiceHarness();
    const lock = new Jarvis2EngineLock();
    const adapter = createMacHelperAdapter({
      send: async (req) => ({ event: "response", id: req.id, ok: true, detail: "ok" }),
    });

    const engine = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock,
      nowMs: () => 1_000,
      requestPlan: async () => {
        await engine.triggerTakeover("esc_double_tap");
        return {
          replyText: "should not speak",
          actions: [{ id: "never-run", kind: "click", targetApp: "Notes", label: "New" }],
        };
      },
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });

    const halted = await engine.handleUtterance("Create a new note in Notes");
    expect(halted.status).toBe("halted_takeover");
    expect(halted.takeoverReason).toBe("esc_double_tap");
    expect(halted.executedActionIds).toEqual([]);
    expect(log.some((entry) => entry.includes("should not speak"))).toBe(false);

    // Mutual-exclusion lock against legacy Jarvis.
    expect(lock.acquire("legacy")).toBe(true);
    const blocked = await engine.handleUtterance("Open Calculator");
    expect(blocked.status).toBe("blocked_lock");
    lock.release("legacy");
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

  it("cancels remaining actions immediately when the screen changes mid-turn or during approval", async () => {
    const { coordinator } = makeVoiceHarness();
    const executed: string[] = [];
    let currentWindow = {
      bundleId: "com.apple.Notes",
      appName: "Notes",
      windowTitle: "Draft 1",
      screenHash: "aaaa1111",
    };

    const adapter = createMacHelperAdapter(
      {
        send: async (req) => ({ event: "response", id: req.id, ok: true, detail: "ok" }),
      },
      {
        captureLook: async () => ({
          bundleId: currentWindow.bundleId,
          appName: currentWindow.appName,
          windowTitle: currentWindow.windowTitle,
          viewportWidth: 1440,
          viewportHeight: 900,
          axSummary: "AXTextArea",
          hasScreenshot: true,
          screenHash: `${currentWindow.screenHash}-img9999`,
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
        // Simulate user or OS switching to a different app while planner was running.
        currentWindow = {
          bundleId: "com.apple.Safari",
          appName: "Safari",
          windowTitle: "Bank Login",
          screenHash: "bbbb2222",
        };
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
  });

  it("enforces real liveControlGate mutual exclusion between old Jarvis (agent) and Jarvis 2", async () => {
    const gateLock = createLiveControlGateLock();
    try {
      // Old Jarvis holding the gate blocks Jarvis 2.
      expect(liveControlGate.begin("agent")).toBe(true);
      expect(gateLock.acquire("jarvis2")).toBe(false);
      expect(gateLock.currentOwner).toBe("legacy");
      liveControlGate.end();

      // Jarvis 2 holding the gate blocks old Jarvis, remote viewers, and computer-use actions.
      expect(gateLock.acquire("jarvis2")).toBe(true);
      expect(liveControlGate.jarvis2Running).toBe(true);
      expect(liveControlGate.begin("agent")).toBe(false);
      expect(liveControlGate.admitViewer()).toBeNull();
      await expect(liveControlGate.withAgent(async () => "nope")).rejects.toThrow("Stop Jarvis 2");

      // Nested turn permit inside an active Jarvis 2 session keeps the gate held until outer release.
      expect(gateLock.acquire("jarvis2")).toBe(true);
      gateLock.release("jarvis2");
      expect(liveControlGate.jarvis2Running).toBe(true);
      gateLock.release("jarvis2");
      expect(liveControlGate.jarvis2Running).toBe(false);

      // Once released, old Jarvis can acquire cleanly.
      expect(liveControlGate.begin("agent")).toBe(true);
      liveControlGate.end();
    } finally {
      gateLock.releaseAll();
      if (liveControlGate.active) liveControlGate.end();
    }
  });
});
