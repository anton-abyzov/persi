import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_SECRET_SLOTS,
  type Jarvis2SecretSlot,
} from "@specweave-studio/shared/jarvis2/protocol";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Jarvis2ConfigStoreLayer from "./Jarvis2ConfigStore.ts";
import { checkJarvis2HttpGate } from "./Jarvis2Http.ts";
import {
  buildMacSystemPrompt,
  evaluateJarvis2Capabilities,
  executeJarvis2PlanTurn,
} from "./Jarvis2Router.ts";
import { createLiveJarvis2Transport, synthesizeJarvis2CloudVoice } from "./Jarvis2Transports.ts";

function makeMemorySecretStoreLayer() {
  const map = new Map<string, Uint8Array>();
  return Layer.succeed(ServerSecretStore.ServerSecretStore, {
    get: (name) => Effect.succeed(Option.fromNullishOr(map.get(name))),
    set: (name, value) =>
      Effect.sync(() => {
        map.set(name, value);
      }),
    create: (name, value) =>
      Effect.sync(() => {
        map.set(name, value);
      }),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = map.get(name);
        if (existing !== undefined) return existing;
        const fresh = new Uint8Array(bytes);
        map.set(name, fresh);
        return fresh;
      }),
    remove: (name) =>
      Effect.sync(() => {
        map.delete(name);
      }),
  });
}

function emptyKeys(): Record<Jarvis2SecretSlot, boolean> {
  return {
    [JARVIS2_SECRET_SLOTS.openaiApi]: false,
    [JARVIS2_SECRET_SLOTS.openrouter]: false,
    [JARVIS2_SECRET_SLOTS.anthropicApi]: false,
    [JARVIS2_SECRET_SLOTS.openaiTranscribe]: false,
    [JARVIS2_SECRET_SLOTS.openaiTts]: false,
    [JARVIS2_SECRET_SLOTS.elevenlabsTts]: false,
  };
}

describe("Jarvis 2 isolated config store and router", () => {
  effectIt.effect("persists isolated jarvis2-config.json and jarvis2-* secret slots without touching liveAgent", () =>
    Effect.gen(function* () {
      const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
      const initial = yield* store.read;
      expect(initial.config.modelProvider).toBe("machine-chatgpt-codex");
      expect(initial.config.voiceOutput).toBe("macos-avspeech");
      expect(initial.keys[JARVIS2_SECRET_SLOTS.openaiApi]).toBe(false);

      const savedKey = yield* store.setKey(JARVIS2_SECRET_SLOTS.openaiApi, "sk-test-isolated");
      expect(savedKey).toBe(true);
      expect(yield* store.hasKey(JARVIS2_SECRET_SLOTS.openaiApi)).toBe(true);

      const updated = yield* store.patch({
        modelProvider: "openai-api",
        voiceOutput: "elevenlabs-tts",
        agreeRecipients: true,
      });
      expect(updated.ok).toBe(true);
      if (updated.ok) {
        expect(updated.snapshot.consentValid).toBe(true);
        expect(updated.snapshot.recipients).toEqual(["ElevenLabs API", "OpenAI API"]);
      }

      const blocked = yield* store.patch({ modelProvider: "claude-code-subscription" });
      expect(blocked).toMatchObject({ ok: false, code: "blocked_tos" });
    }).pipe(
      Effect.provide(
        Jarvis2ConfigStoreLayer.layer.pipe(
          Layer.provide(makeMemorySecretStoreLayer()),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "jarvis2-test-",
            }),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );

  it("reports honest capabilities and refuses missing API keys with zero silent paid fallback", async () => {
    const config = {
      ...JARVIS2_DEFAULT_CONFIG,
      modelProvider: "openai-api" as const,
      modelName: "gpt-6.1-terra",
      speedMode: "ultra-fast" as const,
      speechInput: "parakeet-local" as const,
    };
    const report = evaluateJarvis2Capabilities({ config, keys: emptyKeys() });
    expect(report.skydiveInternals).toBe("unknown");
    expect(report.planner.readiness).toBe("missing_key");
    expect(report.speechInput.readiness).toBe("not_installed");
    expect(report.ultraFastStatus).toBe("unverified_unknown");

    let transportCalled = false;
    const plan = await executeJarvis2PlanTurn({
      config,
      keys: emptyKeys(),
      turn: {
        transcript: "Open Blender and add a cube",
        activeApp: "Finder",
        windowTitle: "Desktop",
        axSummary: "",
        layoutOrientation: null,
        hasScreenshot: true,
      },
      transport: async () => {
        transportCalled = true;
        return { replyText: "unexpected", actions: [] };
      },
    });
    expect(transportCalled).toBe(false);
    expect(plan.ok).toBe(false);
    expect(plan.fallbackAttempted).toBe(false);
    expect(plan.refusedReason).toContain("jarvis2-openai-api");
  });

  it("classifies planner actions deterministically and builds stable-prefix Mac prompts", async () => {
    const prompt = buildMacSystemPrompt({
      transcript: "Add a cube in Blender",
      activeApp: "Blender",
      windowTitle: "Untitled.blend",
      axSummary: "menu bar only",
      layoutOrientation: null,
      hasScreenshot: true,
    });
    expect(prompt.stablePrefix).toContain("macOS");
    expect(prompt.promptHypothesisNote).toContain("unknown");

    const plan = await executeJarvis2PlanTurn({
      config: JARVIS2_DEFAULT_CONFIG,
      keys: emptyKeys(),
      turn: {
        transcript: "Click Add Cube and send email",
        activeApp: "Blender",
        windowTitle: "Untitled.blend",
        axSummary: "",
        layoutOrientation: null,
        hasScreenshot: true,
      },
      transport: async () => ({
        replyText: "Adding a cube, then waiting for your click to send.",
        actions: [
          { id: "1", kind: "click", targetApp: "Blender", label: "Add Cube" },
          { id: "2", kind: "send_message", targetApp: "Mail", label: "Send" },
        ],
      }),
    });
    expect(plan.ok).toBe(true);
    expect(plan.actions[0]?.safety.decision).toBe("harmless_immediate");
    expect(plan.actions[1]?.safety).toMatchObject({
      decision: "confirm_physical_click",
      voiceApprovalAllowed: false,
    });
  });

  it("keeps HTTP routes 404 when JARVIS_2_ENABLED is off and 403 without desktop owner proof", () => {
    expect(
      checkJarvis2HttpGate({ enabled: false, ownApp: true, proofHolds: true, canOperate: true }),
    ).toEqual({ ok: false, status: 404, error: "jarvis2_disabled" });
    expect(
      checkJarvis2HttpGate({ enabled: true, ownApp: false, proofHolds: true, canOperate: true }),
    ).toEqual({ ok: false, status: 403, error: "forbidden" });
    expect(
      checkJarvis2HttpGate({ enabled: true, ownApp: true, proofHolds: true, canOperate: true }),
    ).toEqual({ ok: true });
  });

  it("routes live planner transports without silent paid fallback and blocks consumer Claude subscription", async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  replyText: "Clicked Add.",
                  actions: [{ id: "c1", kind: "click", x: 100, y: 200, label: "Add" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const transport = createLiveJarvis2Transport({
      readSecret: async (slot) => (slot === "jarvis2-openai-api" ? "sk-isolated" : null),
      fetchImpl: mockFetch,
    });

    const prompt = buildMacSystemPrompt({
      transcript: "Click Add",
      activeApp: "Notes",
      windowTitle: "Draft",
      axSummary: "AXButton Add",
      layoutOrientation: null,
      hasScreenshot: false,
    });

    const out = await transport({
      provider: "openai-api",
      model: "gpt-6.1-terra",
      speedMode: "balanced",
      baseUrl: null,
      hasScreenshot: false,
      prompt,
      transcript: "Click Add",
    });
    expect(calls[0]).toBe("https://api.openai.com/v1/chat/completions");
    expect(out.replyText).toBe("Clicked Add.");
    expect(out.actions[0]).toMatchObject({ id: "c1", kind: "click", x: 100, y: 200 });

    await expect(
      transport({
        provider: "claude-code-subscription",
        model: "claude-sonnet-5-5",
        speedMode: "balanced",
        baseUrl: null,
        hasScreenshot: false,
        prompt,
        transcript: "Click Add",
      }),
    ).rejects.toThrow("blocked_tos");

    await expect(
      transport({
        provider: "anthropic-api",
        model: "claude-haiku-5-5",
        speedMode: "balanced",
        baseUrl: null,
        hasScreenshot: false,
        prompt,
        transcript: "Click Add",
      }),
    ).rejects.toThrow("missing_secret:jarvis2-anthropic-api");

    const voiceMissing = await synthesizeJarvis2CloudVoice({
      provider: "elevenlabs-tts",
      text: "Hello",
      voiceName: null,
      readSecret: async () => null,
      fetchImpl: mockFetch,
    });
    expect(voiceMissing).toEqual({ ok: false, error: "missing_secret:jarvis2-elevenlabs-tts" });
  });
});
