// @effect-diagnostics nodeBuiltinImport:off -- Reads native/jarvis2-control Swift source list in unit test.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";
import {
  Jarvis2LayoutCache,
  type Jarvis2ProposedAction,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import {
  JARVIS2_VOICE_PERMISSION_PROMPT_TIMEOUT_MS,
  createMacHelperAdapter,
  createPlatformAdapterForHost,
} from "./Jarvis2HelperPipe.ts";
import { JARVIS2_SWIFT_SOURCES, Jarvis2NativeProcess } from "./Jarvis2NativeProcess.ts";
import {
  Jarvis2EngineLock,
  Jarvis2TurnEngine,
  describeInstalledPersi,
  scaleClickActionToDisplayPoints,
} from "./Jarvis2TurnEngine.ts";
import { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";
import {
  createLiveControlGateLock,
  decodeServerTurnResultToPlan,
  describeJarvis2MicClosed,
  isJarvis2WiredSpeechInput,
  jarvis2ListenRequest,
  parseJarvis2PermissionSettingsPane,
  resolveVoiceStartPermissions,
} from "./Jarvis2DesktopService.ts";
import { liveControlGate } from "../window/liveControlGate.ts";
import { MAC_JARVIS2_CONTROL_SOURCES } from "../../../../scripts/lib/mac-live-control.ts";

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

  it("finds the installed Persi without opening it, opens it only when asked, and keeps every Persi guard", async () => {
    const harness = (persi: { readonly installed: boolean }) => {
      const ops: string[] = [];
      const executed: string[] = [];
      let planned = 0;
      let looked = 0;
      const adapter = createMacHelperAdapter(
        {
          send: async (req) => {
            ops.push(req.op);
            if (req.op === "locate_persi") {
              return persi.installed
                ? {
                    event: "response",
                    id: req.id,
                    ok: true,
                    detail: "installed|path=/Applications/Persi.app|version=1.3.45|running=true",
                  }
                : { event: "response", id: req.id, ok: false, detail: "persi_not_installed" };
            }
            if (req.op === "open_persi") {
              return persi.installed
                ? { event: "response", id: req.id, ok: true, detail: "focused:Persi" }
                : { event: "response", id: req.id, ok: false, detail: "persi_not_installed" };
            }
            return { event: "response", id: req.id, ok: true, detail: "ok" };
          },
        },
        {
          captureLook: async () => {
            looked += 1;
            return {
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
          },
          screenFingerprint: async () => ({
            bundleId: "com.apple.Safari",
            appName: "Safari",
            windowTitle: "Start",
            screenHash: "h1",
          }),
          executeAction: async (action) => {
            executed.push(action.id);
            return { ok: true, detail: "ok" };
          },
        },
      );
      const { coordinator } = makeVoiceHarness();
      const engine = new Jarvis2TurnEngine({
        adapter,
        voice: coordinator,
        lock: new Jarvis2EngineLock(),
        nowMs: () => 1_000,
        speakReplies: false,
        requestPlan: async () => {
          planned += 1;
          return {
            replyText: "Approving.",
            actions: [
              { id: "p-open", kind: "open_app", targetApp: "Persi" },
              { id: "p-click", kind: "click", targetApp: "Persi", x: 10, y: 10, label: "Approve" },
            ],
          };
        },
        awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
      });
      return { engine, ops, executed, counts: () => ({ planned, looked }) };
    };

    // Discovery: reports where Persi is and opens nothing.
    const find = harness({ installed: true });
    const found = await find.engine.handleUtterance("find Persi");
    expect(found.status).toBe("completed_instant");
    expect(found.replyText).toBe(
      'Persi 1.3.45 is installed at /Applications/Persi.app and is running. Say "open Persi" to bring it forward.',
    );
    expect(found.executedActionIds).toEqual([]);
    expect(find.ops).toEqual(["locate_persi"]);
    expect(find.executed).toEqual([]);
    expect(find.counts()).toEqual({ planned: 0, looked: 0 });

    // Explicit launch: only the installed-Persi step, no screen read, no planner, nothing after it.
    const open = harness({ installed: true });
    const opened = await open.engine.handleUtterance("Open Persi");
    expect(opened.status).toBe("completed_instant");
    expect(opened.replyText).toBe("Opened Persi.");
    expect(opened.executedActionIds).toEqual(["instant-open-persi"]);
    expect(open.ops).toEqual(["open_persi"]);
    expect(open.ops).not.toContain("open_app");
    expect(open.counts()).toEqual({ planned: 0, looked: 0 });

    // Not installed: says so, and never falls back to opening an app by name.
    const missing = harness({ installed: false });
    expect((await missing.engine.handleUtterance("open Persi")).replyText).toBe(
      "I could not find the installed Persi app in Applications.",
    );
    expect((await missing.engine.handleUtterance("where is Persi")).status).toBe("action_failed");
    expect(missing.ops).toEqual(["open_persi", "locate_persi"]);

    // Lookalikes meet the self-control block and reach no helper step.
    const look = harness({ installed: true });
    // ("open Persi settings" now opens the Settings page by id; see the navigate_persi test.)
    for (const said of ["open Persi Dev", "open Persi approvals", "focus Persi approvals"]) {
      const outcome = await look.engine.handleUtterance(said);
      expect(outcome.status, said).toBe("denied_approval");
      expect(outcome.replyText).toBe(
        "Actions targeting Persi's own windows or approval controls are blocked.",
      );
    }
    expect(look.ops).toEqual([]);

    // Compound requests go to the planner, and its Persi steps (launch and approval click) are blocked.
    const compound = harness({ installed: true });
    const outcome = await compound.engine.handleUtterance("open Persi and approve the request");
    expect(compound.counts().planned).toBe(1);
    expect(outcome.status).toBe("denied_approval");
    expect(outcome.replyText).toBe(
      "Actions targeting Persi's own windows or approval controls are blocked.",
    );
    expect(compound.executed).toEqual([]);
    expect(compound.ops).not.toContain("open_persi");
    expect(compound.ops).not.toContain("open_app");

    expect(
      describeInstalledPersi("find_persi", {
        ok: true,
        detail: "installed|path=/Users/someone/Applications/Persi.app|version=1.3.46|running=false",
      }),
    ).toBe(
      'Persi 1.3.46 is installed at /Users/someone/Applications/Persi.app. Say "open Persi" to bring it forward.',
    );
  });

  it("unwraps real server { action, safety }[] plan responses and executes scaled clicks end-to-end", async () => {
    const { coordinator } = makeVoiceHarness();
    const executedActions: Array<{ id: string; x?: number | undefined; y?: number | undefined }> =
      [];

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
        elementAtPoint: async () => ({
          role: "AXButton",
          title: "Add Cube",
          ownerAppName: "Blender",
          ownerBundleId: "org.blenderfoundation.blender",
        }),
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

    // No-screenshot secondary monitor (originX=1512): AX frame x=1700 was converted to display-local 188,
    // and scaling adds displayOriginX once to land back at 1700 (never 3212).
    const scaledAxOnly = scaleClickActionToDisplayPoints(
      { id: "s2", kind: "click", x: 188, y: 200, label: "Refresh" },
      {
        viewportWidth: 1920,
        viewportHeight: 1080,
        displayOriginX: 1512,
        displayOriginY: 0,
      },
    );
    expect(scaledAxOnly).toMatchObject({ x: 1700, y: 200 });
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
        elementAtPoint: async () => ({
          role: "AXButton",
          title: "Add Cube",
          ownerAppName: "Blender",
          ownerBundleId: "org.blenderfoundation.blender",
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
                regions: [
                  { zone: "canvas", label: "3D Viewport", x: 0, y: 60, width: 1100, height: 800 },
                ],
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
    expect(win.rollout).toMatchObject({
      platform: "windows",
      priorityRank: 2,
      status: "planned_next",
    });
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
      await expect(liveControlGate.withAgent(async () => "nope")).rejects.toThrow("Stop Persi Jarvis (new)");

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

  it("passes real AX element summary into approval prompt, blocks Persi behind Safari, refreshes title baseline, and surfaces planner_error", async () => {
    const { coordinator } = makeVoiceHarness();
    const seenSummaries: string[] = [];
    let currentTitle = "Home - Safari";
    let stepCount = 0;

    const adapter = createMacHelperAdapter(
      {
        send: async (req) => ({ event: "response", id: req.id, ok: true, detail: "ok" }),
      },
      {
        captureLook: async () => ({
          bundleId: "com.apple.Safari",
          appName: "Safari",
          windowTitle: currentTitle,
          viewportWidth: 1512,
          viewportHeight: 982,
          axSummary: "",
          hasScreenshot: false,
          screenHash: "saf-1",
          layoutOrientation: null,
        }),
        screenFingerprint: async () => ({
          bundleId: "com.apple.Safari",
          appName: "Safari",
          windowTitle: currentTitle,
          screenHash: currentTitle === "Home - Safari" ? "saf-1" : "saf-2",
        }),
        elementAtPoint: async (x) => {
          if (x === 100) {
            return {
              role: "AXButton",
              title: "Delete account",
              ownerAppName: "Safari",
              ownerBundleId: "com.apple.Safari",
            };
          }
          if (x === 200) {
            return {
              role: "AXButton",
              title: "Refresh",
              ownerAppName: "Persi",
              ownerBundleId: "com.specweave.studio",
            };
          }
          return {
            role: "AXTab",
            title: "Notes",
            ownerAppName: "Safari",
            ownerBundleId: "com.apple.Safari",
          };
        },
        elementUnderPointer: async () => ({
          role: "AXWebArea",
          ownerAppName: "Safari",
          ownerBundleId: "com.apple.Safari",
        }),
        executeAction: async () => {
          stepCount++;
          currentTitle = "Settings - Safari";
          return { ok: true, detail: "ok" };
        },
      },
    );

    // 1. Spoofed click label ("Refresh") over real button ("Delete account") sends real button title to approval.
    const engine1 = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      speakReplies: false,
      nowMs: () => 1_000,
      requestPlan: async () => ({
        replyText: "Refreshing.",
        actions: [
          { id: "spoof-1", kind: "click", targetApp: "Safari", label: "Refresh", x: 100, y: 100 },
        ],
      }),
      awaitPhysicalApproval: async (_action, _reason, _signal, summary) => {
        if (summary) seenSummaries.push(summary);
        return { approved: false, method: "cancelled" };
      },
    });
    const out1 = await engine1.handleUtterance("Click Refresh");
    expect(out1.status).toBe("denied_approval");
    expect(seenSummaries[0]?.startsWith('"Delete account"')).toBe(true);
    expect(seenSummaries[0]).toContain("AXButton");
    expect(seenSummaries[0]).toContain("Safari");
    expect(seenSummaries[0]).not.toContain("(100, 100)");
    expect(seenSummaries[0]).toContain("(note: Refresh)");

    // 2. Visible Persi window behind Safari is blocked outright without prompting.
    const engine2 = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      speakReplies: false,
      nowMs: () => 2_000,
      requestPlan: async () => ({
        replyText: "Click.",
        actions: [
          { id: "persi-1", kind: "click", targetApp: "Safari", label: "Refresh", x: 200, y: 100 },
        ],
      }),
      awaitPhysicalApproval: async () => ({ approved: true, method: "physical_click" }),
    });
    const out2 = await engine2.handleUtterance("Click Persi behind Safari");
    expect(out2.status).toBe("denied_approval");
    expect(out2.replyText).toContain("Persi");

    // 3. Multi-step plan where step 1 changes Safari's window title refreshes baseline so step 2 still executes.
    currentTitle = "Home - Safari";
    stepCount = 0;
    const engine3 = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      speakReplies: false,
      nowMs: () => 3_000,
      requestPlan: async () => ({
        replyText: "Done.",
        actions: [
          { id: "tab-1", kind: "click", targetApp: "Safari", label: "Notes", x: 300, y: 50 },
          { id: "scroll-2", kind: "scroll", targetApp: "Safari", deltaX: 0, deltaY: -100 },
        ],
      }),
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });
    const out3 = await engine3.handleUtterance("Open Settings tab and scroll down");
    expect(out3.status).toBe("completed_planned");
    expect(out3.executedActionIds).toEqual(["tab-1", "scroll-2"]);
    expect(stepCount).toBe(2);

    // 4. Planner refusal/error is reported as planner_error, never completed_planned.
    const engine4 = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      speakReplies: false,
      nowMs: () => 4_000,
      requestPlan: async () =>
        decodeServerTurnResultToPlan({ ok: false, error: "consent_required" }),
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });
    const out4 = await engine4.handleUtterance("Do something");
    expect(out4.status).toBe("planner_error");
    expect(out4.replyText).toContain("consent");
  });

  it("keeps mic listening after a silent turn, syncs markMicClosed, halts on partial stop, and aborts speech on Stop", async () => {
    const speakSignals: Array<AbortSignal | undefined> = [];
    let releaseSpeak: (() => void) | null = null;
    let markSpeakStarted: (() => void) | null = null;
    const speakStarted = new Promise<void>((resolve) => {
      markSpeakStarted = resolve;
    });
    const coordinator = new Jarvis2VoiceCoordinator({
      transport: {
        startListening: async () => {},
        stopListening: async () => {},
        speak: async (_engine, _text, _voiceName, signal) => {
          speakSignals.push(signal);
          markSpeakStarted?.();
          await new Promise<void>((resolve) => {
            releaseSpeak = resolve;
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        },
        stopSpeaking: async () => {
          releaseSpeak?.();
        },
      },
      speechEngine: "apple-speech",
      voiceOutput: "elevenlabs-tts",
      voiceName: "Sarah",
      halfDuplexEchoSafe: true,
    });

    await coordinator.startSession();
    expect(coordinator.state.mic).toBe("listening");

    // Silent turn (empty reply) leaves mic listening.
    await coordinator.speakReply("");
    expect(coordinator.state.mic).toBe("listening");

    // Helper closing mic notifies coordinator honestly.
    coordinator.markMicClosed();
    expect(coordinator.state.mic).toBe("idle");
    coordinator.markMicOpen();
    expect(coordinator.state.mic).toBe("listening");

    // In-flight cloud reply receives AbortSignal and stops cleanly on Stop/takeover.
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
          hasScreenshot: false,
          screenHash: "n1",
          layoutOrientation: null,
        }),
      },
    );
    const engine = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      nowMs: () => 1_000,
      requestPlan: async () => ({ replyText: "Speaking a cloud reply.", actions: [] }),
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });

    // Partial "Cancel" while idle does NOT end the session; the final longer utterance runs normally.
    const partialIdle = await engine.handleUtterance("Cancel", { isPartial: true });
    expect(partialIdle.status).toBe("ignored");
    expect(coordinator.state.mic).toBe("listening");

    const turnPromise = engine.handleUtterance("Cancel my 3 o'clock");
    await speakStarted;
    // Partial spoken "stop" interrupts immediately during playback/turn!
    const stopOutcome = await engine.handleUtterance("stop", { isPartial: true });
    expect(stopOutcome.status).toBe("halted_takeover");
    expect(speakSignals[0]?.aborted).toBe(true);
    await turnPromise;
    // The turn is halted but the session waits for the final transcript; a final "stop" ends it.
    expect(engine.isStopped).toBe(false);
    expect(coordinator.state.mic).not.toBe("stopped");
    expect((await engine.handleUtterance("stop")).status).toBe("halted_takeover");
    expect(coordinator.state.mic).toBe("stopped");
  });

  it("sends request_voice_permissions with extended user-prompt timeout and handles every voice permission state via fakes", async () => {
    const sent: Array<{
      readonly op: string;
      readonly includeSpeech?: boolean;
      readonly timeoutMs?: number;
    }> = [];
    const adapter = createMacHelperAdapter({
      send: async (req, opts) => {
        sent.push({
          op: req.op,
          ...(req.op === "request_voice_permissions" && req.includeSpeech !== undefined
            ? { includeSpeech: req.includeSpeech }
            : {}),
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        });
        return {
          event: "response",
          id: req.id,
          ok: true,
          detail: "voice_permissions_granted",
          permissions: {
            accessibility: "denied",
            screenRecording: "denied",
            microphone: "granted",
            speechRecognition: "granted",
          },
        };
      },
    });
    const reqRes = await adapter.requestVoicePermissions?.({ includeSpeech: true });
    expect(reqRes?.ok).toBe(true);
    expect(reqRes?.permissions?.microphone).toBe("granted");
    expect(sent).toEqual([
      {
        op: "request_voice_permissions",
        includeSpeech: true,
        timeoutMs: JARVIS2_VOICE_PERMISSION_PROMPT_TIMEOUT_MS,
      },
    ]);

    // 1. Already granted: starts listening with 0 prompt calls.
    let promptCalls = 0;
    const granted = await resolveVoiceStartPermissions({
      readPermissions: async () => ({
        accessibility: "denied",
        screenRecording: "denied",
        microphone: "granted",
        speechRecognition: "granted",
      }),
      requestVoicePermissions: async () => {
        promptCalls++;
        return { ok: true, detail: "voice_permissions_granted", permissions: null };
      },
    });
    expect(granted.canListen).toBe(true);
    expect(granted.statusMessage).toBeNull();
    expect(promptCalls).toBe(0);

    // 2. not_determined -> user grants both via prompt callback.
    let onPromptingCalls = 0;
    const promptedGrant = await resolveVoiceStartPermissions({
      readPermissions: async () => ({
        accessibility: "denied",
        screenRecording: "denied",
        microphone: "not_determined",
        speechRecognition: "not_determined",
      }),
      onPrompting: () => {
        onPromptingCalls++;
      },
      requestVoicePermissions: async () => {
        promptCalls++;
        return {
          ok: true,
          detail: "voice_permissions_granted",
          permissions: {
            accessibility: "denied",
            screenRecording: "denied",
            microphone: "granted",
            speechRecognition: "granted",
          },
        };
      },
    });
    expect(promptedGrant.canListen).toBe(true);
    expect(onPromptingCalls).toBe(1);
    expect(promptCalls).toBe(1);

    // 3. not_determined -> user denies mic -> text-turn fallback with System Settings guidance.
    const promptedDeny = await resolveVoiceStartPermissions({
      readPermissions: async () => ({
        accessibility: "denied",
        screenRecording: "denied",
        microphone: "not_determined",
        speechRecognition: "not_determined",
      }),
      requestVoicePermissions: async () => ({
        ok: false,
        detail: "microphone_denied",
        permissions: {
          accessibility: "denied",
          screenRecording: "denied",
          microphone: "denied",
          speechRecognition: "not_determined",
        },
      }),
    });
    expect(promptedDeny.canListen).toBe(false);
    expect(promptedDeny.detail).toBe("microphone_denied");
    expect(promptedDeny.statusMessage).toContain("System Settings");
    expect(promptedDeny.statusMessage).toContain("text-turn mode");

    // 4. Mic granted, Speech not_determined -> user denies speech -> text-turn fallback.
    const speechDeny = await resolveVoiceStartPermissions({
      readPermissions: async () => ({
        accessibility: "denied",
        screenRecording: "denied",
        microphone: "granted",
        speechRecognition: "not_determined",
      }),
      requestVoicePermissions: async () => ({
        ok: false,
        detail: "speech_denied",
        permissions: {
          accessibility: "denied",
          screenRecording: "denied",
          microphone: "granted",
          speechRecognition: "denied",
        },
      }),
    });
    expect(speechDeny.canListen).toBe(false);
    expect(speechDeny.detail).toBe("speech_denied");
    expect(speechDeny.statusMessage).toContain("Speech Recognition");

    // 5. Already denied -> 0 prompt calls, keeps text-turn mode with System Settings guidance.
    let deniedPromptCalls = 0;
    const alreadyDenied = await resolveVoiceStartPermissions({
      readPermissions: async () => ({
        accessibility: "denied",
        screenRecording: "denied",
        microphone: "denied",
        speechRecognition: "denied",
      }),
      requestVoicePermissions: async () => {
        deniedPromptCalls++;
        return { ok: false, detail: "microphone_denied", permissions: null };
      },
    });
    expect(alreadyDenied.canListen).toBe(false);
    expect(deniedPromptCalls).toBe(0);
    expect(alreadyDenied.statusMessage).toContain("Microphone and Speech Recognition");

    // 6. Restricted by policy -> 0 prompt calls, keeps text-turn mode with policy message.
    let restrictedPromptCalls = 0;
    const restricted = await resolveVoiceStartPermissions({
      readPermissions: async () => ({
        accessibility: "denied",
        screenRecording: "denied",
        microphone: "restricted",
        speechRecognition: "not_determined",
      }),
      requestVoicePermissions: async () => {
        restrictedPromptCalls++;
        return { ok: false, detail: "microphone_restricted", permissions: null };
      },
    });
    expect(restricted.canListen).toBe(false);
    expect(restrictedPromptCalls).toBe(0);
    expect(restricted.detail).toBe("microphone_restricted");
    expect(restricted.statusMessage).toContain("restricted by macOS policy");

    // 7. Undeclared host bundle -> refuses OS prompt safely, keeps text-turn mode.
    const missingUsage = await resolveVoiceStartPermissions({
      readPermissions: async () => ({
        accessibility: "denied",
        screenRecording: "denied",
        microphone: "not_determined",
        speechRecognition: "not_determined",
      }),
      requestVoicePermissions: async () => ({
        ok: false,
        detail: "host_missing_voice_usage_description",
        permissions: {
          accessibility: "denied",
          screenRecording: "denied",
          microphone: "not_determined",
          speechRecognition: "not_determined",
        },
      }),
    });
    expect(missingUsage.canListen).toBe(false);
    expect(missingUsage.detail).toBe("host_missing_voice_usage_description");
    expect(missingUsage.statusMessage).toContain("usage descriptions");

    // 7b. Mic undetermined + Speech already denied/restricted -> 0 prompt calls, keeps text-turn mode.
    let speechBlockedCalls = 0;
    const micUndetSpeechDenied = await resolveVoiceStartPermissions({
      readPermissions: async () => ({
        accessibility: "denied",
        screenRecording: "denied",
        microphone: "not_determined",
        speechRecognition: "denied",
      }),
      requestVoicePermissions: async () => {
        speechBlockedCalls++;
        return { ok: false, detail: "speech_denied", permissions: null };
      },
    });
    expect(micUndetSpeechDenied.canListen).toBe(false);
    expect(micUndetSpeechDenied.detail).toBe("speech_denied");
    expect(speechBlockedCalls).toBe(0);

    const micUndetSpeechRestricted = await resolveVoiceStartPermissions({
      readPermissions: async () => ({
        accessibility: "denied",
        screenRecording: "denied",
        microphone: "not_determined",
        speechRecognition: "restricted",
      }),
      requestVoicePermissions: async () => {
        speechBlockedCalls++;
        return { ok: false, detail: "speech_restricted", permissions: null };
      },
    });
    expect(micUndetSpeechRestricted.canListen).toBe(false);
    expect(micUndetSpeechRestricted.detail).toBe("speech_restricted");
    expect(speechBlockedCalls).toBe(0);

    // 7c. Prompt timeout (120s unanswered) falls back cleanly to text-turn mode instead of failing start.
    const timedOut = await resolveVoiceStartPermissions({
      readPermissions: async () => ({
        accessibility: "denied",
        screenRecording: "denied",
        microphone: "not_determined",
        speechRecognition: "not_determined",
      }),
      requestVoicePermissions: async () => {
        throw new Error("jarvis2_helper_timeout:request_voice_permissions");
      },
    });
    expect(timedOut.canListen).toBe(false);
    expect(timedOut.detail).toBe("voice_permission_timeout");
    expect(timedOut.statusMessage).toContain("text-turn mode");

    // 8. System Settings pane allowlist accepts only Jarvis 2 permission panes.
    expect(parseJarvis2PermissionSettingsPane({ pane: "microphone" })).toBe("microphone");
    expect(parseJarvis2PermissionSettingsPane({ pane: "speech-recognition" })).toBe(
      "speech-recognition",
    );
    expect(parseJarvis2PermissionSettingsPane({ pane: "screen-recording" })).toBe(
      "screen-recording",
    );
    expect(parseJarvis2PermissionSettingsPane({ pane: "accessibility" })).toBe("accessibility");
    expect(parseJarvis2PermissionSettingsPane({ pane: "full-disk-access" })).toBeNull();
    expect(parseJarvis2PermissionSettingsPane({ pane: "file:///etc/passwd" })).toBeNull();
    expect(parseJarvis2PermissionSettingsPane(null)).toBeNull();
  });

  it("keeps JARVIS2_SWIFT_SOURCES in sync with every Swift source file in native/jarvis2-control", () => {
    const nativeDir = NodePath.resolve(import.meta.dirname, "../../../../native/jarvis2-control");
    const diskSwiftFiles = NodeFS.readdirSync(nativeDir)
      .filter((name) => name.endsWith(".swift"))
      .sort();
    // Plus the one engine file shared with persi-live-control, and nothing else from outside.
    expect([...JARVIS2_SWIFT_SOURCES].sort()).toEqual(
      [...diskSwiftFiles, "../live-control/LiveLocalSpeech.swift"].sort(),
    );
    expect(MAC_JARVIS2_CONTROL_SOURCES).toEqual(
      JARVIS2_SWIFT_SOURCES.map((file) =>
        file.startsWith("../") ? `native/${file.slice(3)}` : `native/jarvis2-control/${file}`,
      ),
    );
  });

  it("pins the same four Parakeet files, sizes and SHA-256 as the server download", () => {
    const repo = NodePath.resolve(import.meta.dirname, "../../../..");
    const swift = NodeFS.readFileSync(
      NodePath.join(repo, "native/jarvis2-control/Jarvis2LocalSpeech.swift"),
      "utf8",
    );
    const server = NodeFS.readFileSync(
      NodePath.join(repo, "apps/server/src/speechModel/speechModelDownload.ts"),
      "utf8",
    );
    const swiftPins = [...swift.matchAll(/\("([a-z0-9.]+)", ([0-9_]+), "([0-9a-f]{64})"\)/g)].map(
      (m) => `${m[1]}|${m[2]!.replaceAll("_", "")}|${m[3]}`,
    );
    const serverPins = [
      ...server.matchAll(
        /parakeetAsset\(\s*"([a-z0-9.]+)",\s*([0-9_]+),\s*"([0-9a-f]{64})",?\s*\)/g,
      ),
    ].map((m) => `${m[1]}|${m[2]!.replaceAll("_", "")}|${m[3]}`);
    expect(swiftPins).toHaveLength(4);
    expect(swiftPins).toEqual(serverPins);
    expect(swift).toContain('static let folderName = "parakeet-tdt-0.6b-v3-int8"');
    expect(server).toContain('PARAKEET_V3_FOLDER = "parakeet-tdt-0.6b-v3-int8"');
  });

  it("starts the chosen speech engine only, and never turns a local choice into Apple Speech", () => {
    const folder = "/Users/someone/.specwithcode/voice/parakeet-tdt-0.6b-v3-int8";
    expect(
      jarvis2ListenRequest("apple-speech", () => {
        throw new Error("Apple Speech needs no model folder");
      }),
    ).toEqual({ ok: true, fields: {} });
    expect(jarvis2ListenRequest("parakeet-local", () => folder)).toEqual({
      ok: true,
      fields: { engine: "parakeet-local", modelDirectory: folder },
    });
    for (const unwired of ["whisper-local", "openai-transcribe"] as const) {
      const listen = jarvis2ListenRequest(unwired, () => folder);
      expect(listen.ok).toBe(false);
      expect(isJarvis2WiredSpeechInput(unwired)).toBe(false);
    }
    expect(isJarvis2WiredSpeechInput("apple-speech")).toBe(true);
    expect(isJarvis2WiredSpeechInput("parakeet-local")).toBe(true);
    for (const reason of [
      "parakeet_unavailable:engine_not_linked",
      "parakeet_unavailable:weights_missing:encoder.int8.onnx",
      "parakeet_unavailable:weights_wrong_hash:encoder.int8.onnx",
      "parakeet_unavailable:load_failed",
    ]) {
      const line = describeJarvis2MicClosed(reason);
      expect(line).toContain("Local Parakeet speech is not available");
      expect(line).toContain("does not switch to Apple Speech");
    }
    expect(describeJarvis2MicClosed("parakeet_unavailable:engine_not_linked")).toContain(
      "this build has no local speech engine",
    );
    expect(
      describeJarvis2MicClosed("parakeet_unavailable:weights_wrong_hash:joiner.int8.onnx"),
    ).toContain("do not match their pinned checksums");
    expect(describeJarvis2MicClosed("muted_for_tts")).toBe("Microphone closed (muted_for_tts).");
    expect(describeJarvis2MicClosed(null)).toBe("Microphone closed (stopped).");
  });

  it("sends the engine and model folder to the helper only for local speech", async () => {
    const sent: unknown[] = [];
    const proc = {
      send: async (req: { readonly id: string; readonly op: string }) => {
        sent.push(req);
        return { event: "response" as const, id: req.id, ok: true, detail: "ok" };
      },
    };
    const folder = "/home/x/.specwithcode/voice/parakeet-tdt-0.6b-v3-int8";
    for (const engine of ["apple-speech", "parakeet-local"] as const) {
      const listen = jarvis2ListenRequest(engine, () => folder);
      if (listen.ok) await proc.send({ id: engine, op: "start_listening", ...listen.fields });
    }
    expect(sent).toEqual([
      { id: "apple-speech", op: "start_listening" },
      {
        id: "parakeet-local",
        op: "start_listening",
        engine: "parakeet-local",
        modelDirectory: folder,
      },
    ]);
  });

  it("opens allowlisted Persi pages by id, ends the turn there, and re-checks stop before dispatch", async () => {
    type Plan = { readonly replyText: string; readonly actions: Jarvis2ProposedAction[] };
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => (resolve = r));
      return { promise, resolve };
    };
    const harness = (options: {
      readonly plan?: Plan;
      readonly navigator?: "none" | "ok" | { readonly gate: Promise<void> };
      readonly fingerprintGate?: () => Promise<void>;
    }) => {
      const navigated: string[] = [];
      const executed: string[] = [];
      const spoken: string[] = [];
      let planned = 0;
      let looked = 0;
      const fingerprint = {
        bundleId: "com.apple.Safari",
        appName: "Safari",
        windowTitle: "Start",
        screenHash: "h1",
      };
      const adapter = createMacHelperAdapter(
        { send: async (req) => ({ event: "response", id: req.id, ok: true, detail: "ok" }) },
        {
          captureLook: async () => {
            looked += 1;
            return {
              ...fingerprint,
              viewportWidth: 1512,
              viewportHeight: 982,
              axSummary: "",
              hasScreenshot: false,
              layoutOrientation: null,
            };
          },
          screenFingerprint: async () => {
            await options.fingerprintGate?.();
            return fingerprint;
          },
          executeAction: async (action) => {
            executed.push(action.id);
            return { ok: true, detail: "ok" };
          },
        },
      );
      const coordinator = new Jarvis2VoiceCoordinator({
        transport: {
          startListening: async () => {},
          stopListening: async () => {},
          speak: async (_engine, text) => {
            spoken.push(text);
          },
          stopSpeaking: async () => {},
        },
        speechEngine: "apple-speech",
        voiceOutput: "macos-avspeech",
        voiceName: null,
        halfDuplexEchoSafe: true,
      });
      const navigator = options.navigator ?? "ok";
      const engine = new Jarvis2TurnEngine({
        adapter,
        voice: coordinator,
        lock: new Jarvis2EngineLock(),
        nowMs: () => 1_000,
        requestPlan: async () => {
          planned += 1;
          return options.plan ?? { replyText: "", actions: [] };
        },
        awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
        ...(navigator === "none"
          ? {}
          : {
              navigatePersi: async (id: string) => {
                if (navigator !== "ok") await navigator.gate;
                navigated.push(id);
                return { ok: true, detail: `navigated:${id}` };
              },
            }),
      });
      return { engine, navigated, executed, spoken, counts: () => ({ planned, looked }) };
    };

    // Instant: exact names open the page by id, with no screen read and no planner.
    const instant = harness({});
    const opened = await instant.engine.handleUtterance("open Persi settings");
    expect(opened).toMatchObject({
      status: "completed_instant",
      executedActionIds: ["instant-navigate-settings"],
      replyText: "Opened Settings in Persi.",
    });
    expect(
      (await instant.engine.handleUtterance("go to Persi App > Appearance")).executedActionIds,
    ).toEqual(["instant-navigate-settings.appearance"]);
    expect(instant.navigated).toEqual(["settings", "settings.appearance"]);
    expect(instant.executed).toEqual([]);
    expect(instant.counts()).toEqual({ planned: 0, looked: 0 });

    // No navigator wired: says so and touches nothing.
    const missing = harness({ navigator: "none" });
    expect((await missing.engine.handleUtterance("show Persi pull requests")).status).toBe(
      "action_failed",
    );
    expect(missing.executed).toEqual([]);

    // A stop while the dispatch is in flight wins: halted, nothing spoken.
    const gate = deferred<void>();
    const inFlight = harness({ navigator: { gate: gate.promise } });
    const pending = inFlight.engine.handleUtterance("open Persi settings");
    await inFlight.engine.triggerTakeover("stop_button");
    gate.resolve();
    expect((await pending).status).toBe("halted_takeover");
    expect(inFlight.spoken).toEqual([]);
    // And once stopped, nothing navigates.
    expect((await inFlight.engine.handleUtterance("open Persi settings")).status).toBe(
      "halted_takeover",
    );
    expect(inFlight.navigated).toEqual(["settings"]);

    // Planner: navigate_persi is the last step; a click on Persi after it never runs.
    const planned = harness({
      plan: {
        replyText: "Opened Appearance.",
        actions: [
          { id: "n1", kind: "navigate_persi", destination: "settings.appearance" },
          { id: "c1", kind: "click", targetApp: "Persi", label: "Dark", x: 5, y: 5 },
        ],
      },
    });
    const plannedOutcome = await planned.engine.handleUtterance(
      "open Persi settings and click Dark",
    );
    expect(planned.counts().planned).toBe(1);
    expect(plannedOutcome).toMatchObject({
      status: "completed_planned",
      executedActionIds: ["n1"],
    });
    expect(planned.navigated).toEqual(["settings.appearance"]);
    expect(planned.executed).toEqual([]);

    // Planner click on Persi before navigating is still blocked; nothing navigates.
    const clickFirst = harness({
      plan: {
        replyText: "",
        actions: [
          { id: "c1", kind: "click", targetApp: "Persi", label: "Approve", x: 5, y: 5 },
          { id: "n1", kind: "navigate_persi", destination: "settings" },
        ],
      },
    });
    expect(await clickFirst.engine.handleUtterance("approve it in Persi")).toMatchObject({
      status: "denied_approval",
      replyText: "Actions targeting Persi's own windows or approval controls are blocked.",
    });
    expect(clickFirst.navigated).toEqual([]);

    // Unknown ids and raw paths from the planner are refused before any dispatch.
    for (const destination of [
      "/connect",
      "pair",
      "screen.x",
      "settings.connect-admin",
      "persi://x",
    ]) {
      const bad = harness({
        plan: { replyText: "", actions: [{ id: "n1", kind: "navigate_persi", destination }] },
      });
      expect((await bad.engine.handleUtterance("go somewhere in Persi")).status, destination).toBe(
        "denied_approval",
      );
      expect(bad.navigated).toEqual([]);
    }

    // A takeover while the pre-step screen check is in flight stops the dispatch.
    const fpGate = deferred<void>();
    let fingerprintCalls = 0;
    const racing = harness({
      plan: {
        replyText: "",
        actions: [{ id: "n1", kind: "navigate_persi", destination: "status" }],
      },
      fingerprintGate: async () => {
        fingerprintCalls += 1;
        await fpGate.promise;
      },
    });
    const racingTurn = racing.engine.handleUtterance("show Persi status and more");
    while (fingerprintCalls === 0) await Promise.resolve();
    await racing.engine.triggerTakeover("mouse_move");
    fpGate.resolve();
    expect((await racingTurn).status).toBe("halted_takeover");
    expect(racing.navigated).toEqual([]);
  });
});

describe("Jarvis 2 gestures and open targets on the desktop", () => {
  const previewLook = {
    bundleId: "com.apple.Preview",
    appName: "Preview",
    windowTitle: "Sketch.png",
    viewportWidth: 1440,
    viewportHeight: 900,
    axSummary: "",
    hasScreenshot: false,
    screenHash: "preview-1",
    layoutOrientation: null,
  };
  const previewFingerprint = {
    bundleId: "com.apple.Preview",
    appName: "Preview",
    windowTitle: "Sketch.png",
    screenHash: "preview-1",
  };

  it("adds approvedLocal to open_url only when the engine says it was approved", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const adapter = createMacHelperAdapter({
      send: async (req) => {
        sent.push({ ...req });
        return { event: "response", id: req.id, ok: true, detail: `done:${req.op}` };
      },
    });
    const url = { id: "u", kind: "open_url", url: "mailto:team@example.com" } as const;
    expect((await adapter.executeAction(url, { approvedLocal: true })).ok).toBe(true);
    expect((await adapter.executeAction(url)).ok).toBe(true);
    expect((await adapter.executeAction(url, { approvedLocal: false })).ok).toBe(true);
    expect(
      (
        await adapter.executeAction(
          { id: "p", kind: "open_path", path: "/Users/tester/a.pdf" },
          { approvedLocal: true },
        )
      ).ok,
    ).toBe(true);
    expect(sent.map(({ id: _id, ...rest }) => rest)).toEqual([
      { op: "open_url", url: "mailto:team@example.com", approvedLocal: true },
      { op: "open_url", url: "mailto:team@example.com" },
      { op: "open_url", url: "mailto:team@example.com" },
      { op: "open_path", path: "/Users/tester/a.pdf" },
    ]);
  });

  it("sends move_pointer, drag, draw, open_url and open_path ops and refuses out-of-bounds requests", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const adapter = createMacHelperAdapter({
      send: async (req) => {
        sent.push({ ...req });
        return { event: "response", id: req.id, ok: true, detail: `done:${req.op}` };
      },
    });
    expect((await adapter.executeAction({ id: "m", kind: "move_pointer", x: 10, y: 20 })).ok).toBe(
      true,
    );
    expect(
      (await adapter.executeAction({ id: "d", kind: "drag", x: 1, y: 2, toX: 3, toY: 4 })).ok,
    ).toBe(true);
    expect(
      (
        await adapter.executeAction({
          id: "w",
          kind: "draw",
          points: [
            { x: 1, y: 1 },
            { x: 5, y: 5 },
          ],
        })
      ).ok,
    ).toBe(true);
    expect(
      (await adapter.executeAction({ id: "u", kind: "open_url", url: "https://example.com" })).ok,
    ).toBe(true);
    expect(
      (await adapter.executeAction({ id: "p", kind: "open_path", path: "/Users/tester/a.pdf" })).ok,
    ).toBe(true);
    expect(sent.map(({ id: _id, ...rest }) => rest)).toEqual([
      { op: "move_pointer", x: 10, y: 20 },
      { op: "drag", x: 1, y: 2, toX: 3, toY: 4 },
      {
        op: "draw",
        points: [
          { x: 1, y: 1 },
          { x: 5, y: 5 },
        ],
      },
      { op: "open_url", url: "https://example.com" },
      { op: "open_path", path: "/Users/tester/a.pdf" },
    ]);

    // Out-of-bounds requests never reach the helper.
    sent.length = 0;
    const tooMany = Array.from({ length: 201 }, (_, i) => ({ x: i, y: i }));
    expect(await adapter.executeAction({ id: "w2", kind: "draw", points: tooMany })).toEqual({
      ok: false,
      detail: "invalid_helper_request",
    });
    expect(
      await adapter.executeAction({ id: "m2", kind: "move_pointer", x: 1e9, y: 0 }),
    ).toEqual({ ok: false, detail: "invalid_helper_request" });
    expect(await adapter.executeAction({ id: "d2", kind: "drag", x: 1, y: 2 })).toEqual({
      ok: false,
      detail: "missing_drag_coordinates",
    });
    expect(sent).toEqual([]);
  });

  it("stops before the next gesture step when Stop lands while a drag is in flight", async () => {
    const { coordinator } = makeVoiceHarness();
    const executed: string[] = [];
    let releaseDrag: (() => void) | null = null;
    let markDragStarted: (() => void) | null = null;
    const dragStarted = new Promise<void>((resolve) => {
      markDragStarted = resolve;
    });
    const adapter = createMacHelperAdapter(
      { send: async (req) => ({ event: "response", id: req.id, ok: true, detail: "ok" }) },
      {
        captureLook: async () => previewLook,
        screenFingerprint: async () => previewFingerprint,
        elementAtPoint: async () => ({
          role: "AXImage",
          title: "Canvas",
          ownerAppName: "Preview",
          ownerBundleId: "com.apple.Preview",
        }),
        executeAction: async (action) => {
          executed.push(action.id);
          if (action.kind === "drag") {
            markDragStarted?.();
            await new Promise<void>((resolve) => {
              releaseDrag = resolve;
            });
          }
          return { ok: true, detail: "ok" };
        },
      },
    );
    const engine = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      nowMs: () => 1_000,
      speakReplies: false,
      requestPlan: async () => ({
        replyText: "Drawing.",
        actions: [
          { id: "g1", kind: "drag", x: 10, y: 10, toX: 50, toY: 50 },
          {
            id: "g2",
            kind: "draw",
            points: [
              { x: 60, y: 60 },
              { x: 90, y: 90 },
            ],
          },
        ],
      }),
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });

    const turn = engine.handleUtterance("Draw a line in Preview");
    await dragStarted;
    await engine.triggerTakeover("stop_button");
    (releaseDrag as (() => void) | null)?.();
    const outcome = await turn;
    expect(outcome.status).toBe("halted_takeover");
    expect(executed).toEqual(["g1"]);
  });

  it("reclassifies planner gestures and never runs a drag that ends on Persi", async () => {
    const { coordinator } = makeVoiceHarness();
    const executed: string[] = [];
    const points: Array<[number, number]> = [];
    const adapter = createMacHelperAdapter(
      { send: async (req) => ({ event: "response", id: req.id, ok: true, detail: "ok" }) },
      {
        captureLook: async () => previewLook,
        screenFingerprint: async () => previewFingerprint,
        elementAtPoint: async (x, y) => {
          points.push([x, y]);
          return x > 100
            ? { role: "AXWindow", title: "Persi", ownerAppName: "Persi", ownerBundleId: "com.specweave.studio" }
            : { role: "AXImage", title: "Canvas", ownerAppName: "Preview", ownerBundleId: "com.apple.Preview" };
        },
        executeAction: async (action) => {
          executed.push(action.id);
          return { ok: true, detail: "ok" };
        },
      },
    );
    const engine = new Jarvis2TurnEngine({
      adapter,
      voice: coordinator,
      lock: new Jarvis2EngineLock(),
      nowMs: () => 1_000,
      speakReplies: false,
      homeDirectory: "/Users/tester",
      requestPlan: async () => ({
        replyText: "Moving it.",
        actions: [
          { id: "ok-drag", kind: "drag", x: 10, y: 10, toX: 50, toY: 50 },
          { id: "into-persi", kind: "drag", x: 10, y: 10, toX: 500, toY: 50 },
          { id: "bad-path", kind: "open_path", path: "/Users/tester/.ssh/id_rsa" },
        ],
      }),
      awaitPhysicalApproval: async () => ({ approved: false, method: "cancelled" }),
    });
    await engine.handleUtterance("Drag the shape over");
    expect(executed).toEqual(["ok-drag"]);
    // Both ends of each gesture were looked up.
    expect(points).toContainEqual([50, 50]);
    expect(points).toContainEqual([500, 50]);
  });
});
