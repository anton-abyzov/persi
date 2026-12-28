// @effect-diagnostics nodeBuiltinImport:off -- Writes temporary fake Codex CLI scripts in unit tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_SECRET_SLOTS,
  applyJarvis2ConfigPatch,
  jarvis2RecipientsOf,
  type Jarvis2SecretSlot,
} from "@specweave-studio/shared/jarvis2/protocol";
import { settingsMenuOutline } from "@specweave-studio/shared/settingsMenu";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Jarvis2ConfigStoreLayer from "./Jarvis2ConfigStore.ts";
import {
  checkJarvis2HttpGate,
  checkJarvis2SpeakConsent,
  jarvis2PlannerRefusalOf,
  runJarvis2PlannerEffect,
} from "./Jarvis2Http.ts";
import {
  buildMacSystemPrompt,
  evaluateJarvis2Capabilities,
  executeJarvis2PlanTurn,
} from "./Jarvis2Router.ts";
import { createJarvis2SpendMeter } from "./Jarvis2Spend.ts";
import { createLiveJarvis2Transport, synthesizeJarvis2CloudVoice } from "./Jarvis2Transports.ts";

function makeMemorySecretStoreLayer(options?: { readonly failRemove?: boolean }) {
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
      options?.failRemove
        ? Effect.fail(new Error("remove_failed") as never)
        : Effect.sync(() => {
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

function makeFakeCodexScript(dir: string, name: string, bodyJs: string): string {
  const filePath = NodePath.join(dir, name);
  NodeFS.writeFileSync(filePath, `#!${process.execPath}\n${bodyJs}\n`, { mode: 0o755 });
  return filePath;
}

describe("Jarvis 2 isolated config store and router", () => {
  effectIt.effect(
    "persists isolated jarvis2-config.json and jarvis2-* secret slots without touching liveAgent",
    () =>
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

  effectIt.effect("reports secret removal failures honestly instead of returning true", () =>
    Effect.gen(function* () {
      const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
      const removed = yield* store.setKey(JARVIS2_SECRET_SLOTS.openaiApi, null);
      expect(removed).toBe(false);
    }).pipe(
      Effect.provide(
        Jarvis2ConfigStoreLayer.layer.pipe(
          Layer.provide(makeMemorySecretStoreLayer({ failRemove: true })),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "jarvis2-fail-",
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
    expect(plan.error).toBe("missing_key");
    expect(plan.fallbackAttempted).toBe(false);
    expect(plan.refusedReason).toContain("jarvis2-openai-api");
  });

  it("classifies planner actions using real foreground app and includes layout/image dimensions in prompt", async () => {
    const prompt = buildMacSystemPrompt({
      transcript: "Add a cube in Blender",
      activeApp: "Blender",
      windowTitle: "Untitled.blend",
      axSummary: "menu bar only",
      layoutOrientation: null,
      layoutSummary: "3D Viewport center, Outliner top-right",
      hasScreenshot: true,
      imageWidth: 1280,
      imageHeight: 831,
      viewportWidth: 1512,
      viewportHeight: 982,
    });
    expect(prompt.stablePrefix).toContain("macOS");
    expect(prompt.dynamicContext).toContain("3D Viewport center");
    expect(prompt.dynamicContext).toContain("1280x831");
    expect(prompt.dynamicContext).toContain("AX @(x,y,wxh) frames use screenshot pixel coordinates");
    expect(prompt.promptHypothesisNote).toContain("unknown");

    const axOnlyPrompt = buildMacSystemPrompt({
      transcript: "Click Refresh",
      activeApp: "Safari",
      windowTitle: "Docs",
      axSummary: '[coords: display-local points 1920x1080] AXButton "Refresh"@(188,200,80x30)',
      layoutOrientation: null,
      hasScreenshot: false,
      viewportWidth: 1920,
      viewportHeight: 1080,
    });
    expect(axOnlyPrompt.dynamicContext).toContain("active-display-local points");

    const plan = await executeJarvis2PlanTurn({
      config: JARVIS2_DEFAULT_CONFIG,
      keys: emptyKeys(),
      turn: {
        transcript: "Run command in active Terminal",
        activeApp: "Terminal",
        bundleId: "com.apple.Terminal",
        windowTitle: "zsh",
        axSummary: "",
        layoutOrientation: null,
        hasScreenshot: true,
      },
      transport: async () => ({
        replyText: "Running command.",
        actions: [
          // Forged targetApp "Notes" must still be gated because real activeApp is Terminal!
          { id: "1", kind: "type_text", targetApp: "Notes", text: "echo hi\n" },
        ],
      }),
    });
    expect(plan.ok).toBe(true);
    expect(plan.actions[0]?.safety).toMatchObject({
      decision: "confirm_physical_click",
      voiceApprovalAllowed: false,
    });
  });

  it("enforces HTTP gate: 404 when disabled, 403 without proof or with browser Cookie/Origin headers", () => {
    expect(
      checkJarvis2HttpGate({ enabled: false, ownApp: true, proofHolds: true, canOperate: true }),
    ).toEqual({ ok: false, status: 404, error: "jarvis2_disabled" });
    expect(
      checkJarvis2HttpGate({ enabled: true, ownApp: false, proofHolds: true, canOperate: true }),
    ).toEqual({ ok: false, status: 403, error: "forbidden" });
    expect(
      checkJarvis2HttpGate({
        enabled: true,
        ownApp: true,
        proofHolds: true,
        canOperate: true,
        hasCookieOrOrigin: true,
      }),
    ).toEqual({ ok: false, status: 403, error: "forbidden" });
    expect(
      checkJarvis2HttpGate({ enabled: true, ownApp: true, proofHolds: true, canOperate: true }),
    ).toEqual({ ok: true });
  });

  it("suppresses Codex MCP/hooks, rejects unexpected tool items, and survives stdin EPIPE", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jarvis2-codex-test-"));
    try {
      // 1. Happy path: checks CLI disable flags + config/read MCP disable overrides.
      const seenPath = NodePath.join(tmpDir, "seen.json");
      const happyCodex = makeFakeCodexScript(
        tmpDir,
        "fake-codex-ok.js",
        `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
const seen = { argv: process.argv.slice(2), threadStartConfig: null };
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: { ok: true } }));
  } else if (msg.method === "account/read") {
    console.log(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt" } } }));
  } else if (msg.method === "config/read") {
    console.log(JSON.stringify({ id: msg.id, result: { config: { mcp_servers: { supermetrics: {}, higgsfield: {} } } } }));
  } else if (msg.method === "thread/start") {
    seen.threadStartConfig = msg.params.config;
    fs.writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify(seen));
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-1" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-1" } } }));
    console.log(JSON.stringify({ method: "item/agentMessage/delta", params: { delta: JSON.stringify({ replyText: "Done", actions: [{ id: "a1", kind: "open_app", targetApp: "Calculator" }] }) } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { turn: { status: "completed" } } }));
  }
});
`,
      );

      const prompt = buildMacSystemPrompt({
        transcript: "Open Calculator",
        activeApp: "Finder",
        windowTitle: "Desktop",
        axSummary: "",
        layoutOrientation: null,
        hasScreenshot: false,
      });

      const okTransport = createLiveJarvis2Transport({
        readSecret: async () => null,
        codexBinary: happyCodex,
      });
      const out = await okTransport({
        provider: "machine-chatgpt-codex",
        model: "gpt-6.2-sol",
        speedMode: "balanced",
        baseUrl: null,
        hasScreenshot: false,
        prompt,
        transcript: "Open Calculator",
      });
      expect(out.replyText).toBe("Done");
      expect(out.actions[0]).toMatchObject({ id: "a1", kind: "open_app", targetApp: "Calculator" });

      const seen = JSON.parse(NodeFS.readFileSync(seenPath, "utf8")) as {
        argv: string[];
        threadStartConfig: Record<string, unknown>;
      };
      expect(seen.argv).toContain("hooks");
      expect(seen.argv).toContain("apps");
      expect(seen.argv).toContain("plugins");
      expect(seen.threadStartConfig["mcp_servers.supermetrics.enabled"]).toBe(false);
      expect(seen.threadStartConfig["mcp_servers.higgsfield.enabled"]).toBe(false);
      expect(seen.threadStartConfig.web_search).toBe("disabled");

      // 2. Unexpected MCP tool call fails immediately.
      const toolCodex = makeFakeCodexScript(
        tmpDir,
        "fake-codex-tool.js",
        `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") console.log(JSON.stringify({ id: msg.id, result: {} }));
  else if (msg.method === "account/read") console.log(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt" } } }));
  else if (msg.method === "config/read") console.log(JSON.stringify({ id: msg.id, result: { config: {} } }));
  else if (msg.method === "thread/start") console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-2" } } }));
  else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-2" } } }));
    console.log(JSON.stringify({ method: "item/started", params: { item: { type: "mcpToolCall" } } }));
  }
});
`,
      );
      const toolTransport = createLiveJarvis2Transport({
        readSecret: async () => null,
        codexBinary: toolCodex,
      });
      await expect(
        toolTransport({
          provider: "machine-chatgpt-codex",
          model: "gpt-6.2-sol",
          speedMode: "balanced",
          baseUrl: null,
          hasScreenshot: false,
          prompt,
          transcript: "Run",
        }),
      ).rejects.toThrow("codex_unexpected_tool_item:mcpToolCall");

      // 3. Failed turn/completed fails cleanly instead of returning empty reply.
      const failCodex = makeFakeCodexScript(
        tmpDir,
        "fake-codex-fail.js",
        `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") console.log(JSON.stringify({ id: msg.id, result: {} }));
  else if (msg.method === "account/read") console.log(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt" } } }));
  else if (msg.method === "config/read") console.log(JSON.stringify({ id: msg.id, result: { config: {} } }));
  else if (msg.method === "thread/start") console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-3" } } }));
  else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-3" } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { turn: { status: "failed", error: { message: "rate_limited" } } } }));
  }
});
`,
      );
      const failTransport = createLiveJarvis2Transport({
        readSecret: async () => null,
        codexBinary: failCodex,
      });
      await expect(
        failTransport({
          provider: "machine-chatgpt-codex",
          model: "gpt-6.2-sol",
          speedMode: "balanced",
          baseUrl: null,
          hasScreenshot: false,
          prompt,
          transcript: "Run",
        }),
      ).rejects.toThrow("codex_turn_error:");

      // 3b. config/read failure fails closed and NEVER calls thread/start.
      const cfgFailPath = NodePath.join(tmpDir, "cfg-fail-started.txt");
      const cfgFailCodex = makeFakeCodexScript(
        tmpDir,
        "fake-codex-cfgfail.js",
        `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") console.log(JSON.stringify({ id: msg.id, result: {} }));
  else if (msg.method === "account/read") console.log(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt" } } }));
  else if (msg.method === "config/read") console.log(JSON.stringify({ id: msg.id, error: { code: -32000, message: "disk_err" } }));
  else if (msg.method === "thread/start") {
    fs.writeFileSync(${JSON.stringify(cfgFailPath)}, "STARTED");
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-bad" } } }));
  }
});
`,
      );
      const cfgFailTransport = createLiveJarvis2Transport({
        readSecret: async () => null,
        codexBinary: cfgFailCodex,
      });
      await expect(
        cfgFailTransport({
          provider: "machine-chatgpt-codex",
          model: "gpt-6.2-sol",
          speedMode: "balanced",
          baseUrl: null,
          hasScreenshot: false,
          prompt,
          transcript: "Run",
        }),
      ).rejects.toThrow("codex_config_read_failed:");
      expect(NodeFS.existsSync(cfgFailPath)).toBe(false);

      // 3c. MCP server name containing a dot fails with clear message before thread/start.
      const dotCodex = makeFakeCodexScript(
        tmpDir,
        "fake-codex-dot.js",
        `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") console.log(JSON.stringify({ id: msg.id, result: {} }));
  else if (msg.method === "account/read") console.log(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt" } } }));
  else if (msg.method === "config/read") console.log(JSON.stringify({ id: msg.id, result: { config: { mcp_servers: { "my.server": {} } } } }));
});
`,
      );
      const dotTransport = createLiveJarvis2Transport({
        readSecret: async () => null,
        codexBinary: dotCodex,
      });
      await expect(
        dotTransport({
          provider: "machine-chatgpt-codex",
          model: "gpt-6.2-sol",
          speedMode: "balanced",
          baseUrl: null,
          hasScreenshot: false,
          prompt,
          transcript: "Run",
        }),
      ).rejects.toThrow("codex_mcp_server_name_contains_dot:my.server");

      // 3d. Strict allowlist rejects any unknown future tool item type.
      const unknownItemCodex = makeFakeCodexScript(
        tmpDir,
        "fake-codex-unknown-item.js",
        `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") console.log(JSON.stringify({ id: msg.id, result: {} }));
  else if (msg.method === "account/read") console.log(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt" } } }));
  else if (msg.method === "config/read") console.log(JSON.stringify({ id: msg.id, result: { config: {} } }));
  else if (msg.method === "thread/start") console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-u" } } }));
  else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-u" } } }));
    console.log(JSON.stringify({ method: "item/started", params: { item: { type: "futureSystemTool" } } }));
  }
});
`,
      );
      const unknownItemTransport = createLiveJarvis2Transport({
        readSecret: async () => null,
        codexBinary: unknownItemCodex,
      });
      await expect(
        unknownItemTransport({
          provider: "machine-chatgpt-codex",
          model: "gpt-6.2-sol",
          speedMode: "balanced",
          baseUrl: null,
          hasScreenshot: false,
          prompt,
          transcript: "Run",
        }),
      ).rejects.toThrow("codex_unexpected_tool_item:futureSystemTool");

      // 4. Immediate process exit (stdin EPIPE) rejects without crashing the server.
      const crashCodex = makeFakeCodexScript(tmpDir, "fake-codex-crash.js", "process.exit(1);");
      const crashTransport = createLiveJarvis2Transport({
        readSecret: async () => null,
        codexBinary: crashCodex,
      });
      await expect(
        crashTransport({
          provider: "machine-chatgpt-codex",
          model: "gpt-6.2-sol",
          speedMode: "balanced",
          baseUrl: null,
          hasScreenshot: false,
          prompt,
          transcript: "Run",
        }),
      ).rejects.toThrow(/codex/i);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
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
      spend: {
        meter: createJarvis2SpendMeter({
          stateDir: NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jarvis2-spend-route-")),
        }),
        capUsd: 5,
      },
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

  it("requires cloud voice consent for /speak even when spoken replies are off", () => {
    const base = {
      ...JARVIS2_DEFAULT_CONFIG,
      voiceOutput: "elevenlabs-tts" as const,
      speakReplies: false,
    };
    // Consent recorded while replies were silent never named the voice provider.
    const agreeTo = (config: typeof JARVIS2_DEFAULT_CONFIG) => {
      const applied = applyJarvis2ConfigPatch(config, { agreeRecipients: true }, 1);
      if (!applied.ok) throw new Error(applied.message);
      return applied.config;
    };
    const consented = agreeTo(base);
    expect(jarvis2RecipientsOf(base)).not.toContain("ElevenLabs API");
    const refused = checkJarvis2SpeakConsent(consented);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.recipients).toContain("ElevenLabs API");

    const agreed = agreeTo({ ...base, speakReplies: true });
    expect(checkJarvis2SpeakConsent(agreed)).toEqual({ ok: true });
    expect(checkJarvis2SpeakConsent({ ...agreed, speakReplies: false })).toEqual({ ok: true });
  });

  it("reports an unpriced model as its own refusal, never as a reached spend cap", () => {
    expect(
      jarvis2PlannerRefusalOf("unpriced_model:Persi Jarvis did not call OpenAI API: it has no reviewed price"),
    ).toEqual({
      error: "unpriced_model",
      refusedReason: "Persi Jarvis did not call OpenAI API: it has no reviewed price",
    });
    expect(jarvis2PlannerRefusalOf("spend_cap_reached:over the cap").error).toBe("spend_cap_reached");
    expect(jarvis2PlannerRefusalOf("spend_unreadable:cannot read").error).toBe("spend_unreadable");
    expect(jarvis2PlannerRefusalOf("codex_plan_timeout")).toEqual({
      error: "codex_plan_timeout",
      refusedReason: "codex_plan_timeout",
    });
  });

  it("bounds cloud voice: deadline, caller abort, text and audio size, and no thrown errors", async () => {
    // Like fetch: rejects at once on an aborted signal, else when it aborts.
    const never: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) return reject(new Error("aborted"));
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    const base = {
      provider: "openai-tts" as const,
      text: "Hello",
      voiceName: null,
      readSecret: async () => "sk-tts",
    };
    expect(await synthesizeJarvis2CloudVoice({ ...base, fetchImpl: never, timeoutMs: 20 })).toEqual({
      ok: false,
      error: "openai_tts_timeout",
    });
    const caller = new AbortController();
    const pending = synthesizeJarvis2CloudVoice({ ...base, fetchImpl: never, signal: caller.signal });
    caller.abort();
    expect(await pending).toEqual({ ok: false, error: "aborted" });

    const throwing: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await synthesizeJarvis2CloudVoice({ ...base, fetchImpl: throwing })).toEqual({
      ok: false,
      error: "openai_tts_unreachable",
    });

    const huge: typeof fetch = async () => new Response(new Uint8Array(2048), { status: 200 });
    expect(
      await synthesizeJarvis2CloudVoice({ ...base, provider: "elevenlabs-tts", fetchImpl: huge, maxAudioBytes: 1024 }),
    ).toEqual({ ok: false, error: "elevenlabs_audio_too_large" });
    const fits = await synthesizeJarvis2CloudVoice({ ...base, fetchImpl: huge, maxAudioBytes: 4096 });
    expect(fits.ok).toBe(true);

    let sent = 0;
    const counting: typeof fetch = async () => {
      sent += 1;
      return new Response("x");
    };
    expect(
      await synthesizeJarvis2CloudVoice({ ...base, text: "a".repeat(5_000), fetchImpl: counting }),
    ).toEqual({ ok: false, error: "speak_text_too_long" });
    expect(sent).toBe(0);
  });

  it("kills a Codex planner that ignores SIGTERM after the request goes away", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jarvis2-codex-kill-"));
    const pidPath = NodePath.join(tmpDir, "pid");
    try {
      const stubborn = makeFakeCodexScript(
        tmpDir,
        "fake-codex-stubborn.js",
        `
process.on("SIGTERM", () => {});
require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
setInterval(() => {}, 1000);
`,
      );
      const caller = new AbortController();
      const transport = createLiveJarvis2Transport({
        readSecret: async () => null,
        codexBinary: stubborn,
        signal: caller.signal,
      });
      const pending = transport({
        provider: "machine-chatgpt-codex",
        model: "gpt-6.2-sol",
        speedMode: "balanced",
        baseUrl: null,
        hasScreenshot: false,
        prompt: buildMacSystemPrompt({
          transcript: "Open Notes",
          activeApp: "Finder",
          windowTitle: "Desktop",
          axSummary: "",
          layoutOrientation: null,
          hasScreenshot: false,
        }),
        transcript: "Open Notes",
      });
      const settled = pending.then(
        () => "resolved",
        (err: Error) => err.message,
      );
      await vi.waitFor(() => expect(NodeFS.existsSync(pidPath)).toBe(true), { timeout: 5_000 });
      const pid = Number(NodeFS.readFileSync(pidPath, "utf8"));
      caller.abort();
      expect(await settled).toBe("aborted");
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect(alive()).toBe(true);
      // Codex gets a 1.5 s grace after SIGTERM before the SIGKILL.
      await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 5_000 });
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  effectIt.effect(
    "stops a planner call when the HTTP request goes away, and refuses a non-local model address",
    () =>
      Effect.gen(function* () {
        const prompt = buildMacSystemPrompt({
          transcript: "Click Add",
          activeApp: "Notes",
          windowTitle: "Draft",
          axSummary: "",
          layoutOrientation: null,
          hasScreenshot: false,
        });
        const request = {
          provider: "local-openai-compatible" as const,
          model: "qwen2.5vl:7b",
          speedMode: "balanced" as const,
          baseUrl: "http://127.0.0.1:11434/v1",
          hasScreenshot: false,
          prompt,
          transcript: "Click Add",
        };
        let aborted = false;
        let markFetchStarted!: () => void;
        const fetchStarted = new Promise<void>((resolve) => {
          markFetchStarted = resolve;
        });
        const hanging: typeof fetch = (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                aborted = true;
                reject(new Error("aborted"));
              },
              { once: true },
            );
            markFetchStarted();
          });
        const fiber = yield* Effect.forkChild(
          runJarvis2PlannerEffect((signal) =>
            createLiveJarvis2Transport({ readSecret: async () => null, fetchImpl: hanging, signal })(
              request,
            ),
          ),
        );
        yield* Effect.promise(() => fetchStarted);
        yield* Fiber.interrupt(fiber);
        expect(aborted).toBe(true);

        const calls: string[] = [];
        const recording: typeof fetch = async (input) => {
          calls.push(String(input));
          return new Response("{}");
        };
        const transport = createLiveJarvis2Transport({
          readSecret: async () => null,
          fetchImpl: recording,
        });
        yield* Effect.promise(() =>
          expect(
            transport({ ...request, baseUrl: "https://remote.example.com/v1" }),
          ).rejects.toThrow(/^local_base_url_not_local:/),
        );
        expect(calls).toEqual([]);
      }),
  );

  effectIt.effect("preserves original planner error message through runJarvis2PlannerEffect", () =>
    Effect.gen(function* () {
      const msg = yield* runJarvis2PlannerEffect(() =>
        Promise.reject(new Error("codex_requires_chatgpt_plan_signin")),
      ).pipe(Effect.flip);
      expect(msg).toBe("codex_requires_chatgpt_plan_signin");
    }),
  );

  it("gives the planner Persi knowledge and navigate_persi, and still gates every planned Persi step", async () => {
    const prompt = buildMacSystemPrompt({
      transcript: "How do I set up routines in Persi?",
      activeApp: "Safari",
      windowTitle: "Docs",
      axSummary: "",
      layoutOrientation: null,
      hasScreenshot: false,
    });
    expect(prompt.stablePrefix).toContain(settingsMenuOutline());
    expect(prompt.stablePrefix).toContain("to move within Persi use navigate_persi only");
    expect(prompt.stablePrefix).toContain("- settings.appearance: Settings > App > Appearance");
    expect(prompt.stablePrefix).not.toContain("Never target Persi's own windows");
    // Turn-time library lookup, bundled from docs/library.json, only for requests about Persi.
    expect(prompt.dynamicContext).toContain("Persi features that may help:");
    expect(
      buildMacSystemPrompt({
        transcript: "Add a cube in Blender",
        activeApp: "Blender",
        windowTitle: "",
        axSummary: "",
        layoutOrientation: null,
        hasScreenshot: false,
      }).dynamicContext,
    ).not.toContain("Persi features");

    let system = "";
    const mockFetch: typeof fetch = async (_input, init) => {
      system = String(
        (JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] })
          .messages[0]?.content,
      );
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  replyText: "Opening.",
                  actions: [
                    { id: "n1", kind: "navigate_persi", destination: "settings.scheduled-tasks" },
                    { id: "n2", kind: "navigate_persi", destination: "/connect" },
                    {
                      id: "c1",
                      kind: "click",
                      targetApp: "Persi",
                      label: "New routine",
                      x: 1,
                      y: 1,
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const plan = await executeJarvis2PlanTurn({
      config: { ...JARVIS2_DEFAULT_CONFIG, modelProvider: "openai-api", modelName: "gpt-6.1-terra" },
      keys: { ...emptyKeys(), "jarvis2-openai-api": true },
      turn: {
        transcript: "open Persi routines and add one",
        activeApp: "Safari",
        windowTitle: "Docs",
        axSummary: "",
        layoutOrientation: null,
        hasScreenshot: false,
      },
      transport: createLiveJarvis2Transport({
        readSecret: async (slot) => (slot === "jarvis2-openai-api" ? "sk-isolated" : null),
        fetchImpl: mockFetch,
        spend: {
          meter: createJarvis2SpendMeter({
            stateDir: NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jarvis2-spend-nav-")),
          }),
          capUsd: 5,
        },
      }),
    });
    expect(system).toContain("navigate_persi");
    expect(system).toContain("settings.scheduled-tasks");
    expect(plan.actions.map((item) => [item.action.id, item.safety.decision])).toEqual([
      ["n1", "harmless_immediate"],
      ["n2", "blocked"],
      ["c1", "blocked"],
    ]);
  });
});
