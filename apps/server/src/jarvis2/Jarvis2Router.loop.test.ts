// @effect-diagnostics nodeBuiltinImport:off -- Temp state dir for the spend meter.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { JARVIS2_DEFAULT_CONFIG } from "@specweave-studio/shared/jarvis2/protocol";
import {
  JARVIS2_LOOP_HISTORY_MAX_STEPS,
  decodeJarvis2ServerPlanResponse,
  formatJarvis2StepHistory,
  parseJarvis2PlannerJson,
  type Jarvis2StepHistoryEntry,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import { describe, expect, it } from "vite-plus/test";

import { buildMacSystemPrompt, executeJarvis2PlanTurn } from "./Jarvis2Router.ts";
import { createJarvis2SpendMeter } from "./Jarvis2Spend.ts";
import { createLiveJarvis2Transport } from "./Jarvis2Transports.ts";

const NO_KEYS = {
  "jarvis2-openai-api": false,
  "jarvis2-openrouter": false,
  "jarvis2-anthropic-api": false,
  "jarvis2-openai-transcribe": false,
  "jarvis2-openai-tts": false,
  "jarvis2-elevenlabs-tts": false,
} as const;

const HISTORY: readonly Jarvis2StepHistoryEntry[] = [
  {
    step: 1,
    progressNote: "Opened Notes",
    actions: [{ kind: "open_app", targetApp: "Notes", outcome: "launched:Notes" }],
  },
  { step: 2, actions: [{ kind: "click", label: "New Note", outcome: "ok" }] },
];

describe("Jarvis 2 multi-step planner contract", () => {
  it("parses done and progressNote and keeps legacy replies without them", () => {
    const loop = parseJarvis2PlannerJson(
      JSON.stringify({ replyText: "", actions: [], done: false, progressNote: "  Opened menu " }),
    );
    expect(loop.done).toBe(false);
    expect(loop.progressNote).toBe("Opened menu");
    const odd = parseJarvis2PlannerJson(JSON.stringify({ replyText: "x", done: "no" }));
    expect("done" in odd).toBe(false);
    const legacy = parseJarvis2PlannerJson(JSON.stringify({ replyText: "Hi", actions: [] }));
    expect(legacy).toEqual({ replyText: "Hi", actions: [] });

    const decoded = decodeJarvis2ServerPlanResponse({ ok: true, done: false, progressNote: "n" });
    expect(decoded).toEqual({ ok: true, done: false, progressNote: "n" });
    expect(decodeJarvis2ServerPlanResponse({ ok: true, replyText: "Hi" })?.done).toBeUndefined();
    expect(decodeJarvis2ServerPlanResponse({ ok: true, done: "yes" })).toBeNull();
  });

  it("formats a concise, capped step history without typed text", () => {
    const many: Jarvis2StepHistoryEntry[] = Array.from({ length: 11 }, (_, i) => ({
      step: i + 1,
      actions: [{ kind: "scroll", outcome: "ok" }],
    }));
    const text = formatJarvis2StepHistory(many);
    expect(text.split("\n")).toHaveLength(JARVIS2_LOOP_HISTORY_MAX_STEPS);
    expect(text).not.toContain("Step 3:");
    expect(text).toContain("Step 11: scroll -> ok");

    const formatted = formatJarvis2StepHistory(HISTORY);
    expect(formatted).toBe(
      'Step 1 (Opened Notes): open_app Notes -> launched:Notes\nStep 2: click "New Note" -> ok',
    );
    const long = formatJarvis2StepHistory([
      { step: 1, actions: [{ kind: "click", label: "x".repeat(500), outcome: "ok" }] },
    ]);
    expect(long.length).toBeLessThan(120);
  });

  it("tells the planner about done and sends prior steps only after step 1", () => {
    const base = {
      transcript: "Make a new note",
      activeApp: "Notes",
      windowTitle: "Notes",
      axSummary: "",
      layoutOrientation: null,
      hasScreenshot: false,
    } as const;
    const first = buildMacSystemPrompt({ ...base, stepIndex: 1, stepHistory: [] });
    expect(first.stablePrefix).toContain("done=true");
    expect(first.dynamicContext).not.toContain("Prior Steps");
    const legacy = buildMacSystemPrompt(base);
    expect(legacy.dynamicContext).toBe(first.dynamicContext);

    const third = buildMacSystemPrompt({ ...base, stepIndex: 3, stepHistory: HISTORY });
    expect(third.stablePrefix).toBe(first.stablePrefix);
    expect(third.dynamicContext).toContain("Step: 3");
    expect(third.dynamicContext).toContain("Prior Steps:\nStep 1 (Opened Notes)");
  });

  it("returns done while still classifying every action of a later step", async () => {
    const plan = await executeJarvis2PlanTurn({
      config: JARVIS2_DEFAULT_CONFIG,
      keys: NO_KEYS,
      turn: {
        transcript: "open Notes and then approve the Persi prompt",
        activeApp: "Notes",
        windowTitle: "Notes",
        axSummary: "",
        layoutOrientation: null,
        hasScreenshot: false,
        stepIndex: 2,
        stepHistory: HISTORY,
      },
      transport: async (request) => {
        expect(request.prompt.dynamicContext).toContain("Prior Steps");
        return {
          replyText: "",
          actions: [
            { id: "p1", kind: "focus_app", targetApp: "Persi" },
            { id: "s1", kind: "send_message", label: "Send" },
          ],
          done: false,
          progressNote: "Switching apps",
        };
      },
    });
    expect(plan.ok).toBe(true);
    expect(plan.done).toBe(false);
    expect(plan.progressNote).toBe("Switching apps");
    expect(plan.actions[0]?.safety.decision).toBe("blocked");
    expect(plan.actions[1]?.safety).toMatchObject({
      decision: "confirm_physical_click",
      voiceApprovalAllowed: false,
    });
  });

  it("sends the history to a live transport and reads done back (mocked fetch)", async () => {
    const bodies: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  replyText: "Done.",
                  actions: [],
                  done: true,
                  progressNote: "Note created",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const transport = createLiveJarvis2Transport({
      readSecret: async (slot) => (slot === "jarvis2-openai-api" ? "sk-test" : null),
      fetchImpl: mockFetch,
      spend: {
        meter: createJarvis2SpendMeter({
          stateDir: NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jarvis2-spend-loop-")),
        }),
        capUsd: 5,
      },
    });
    const prompt = buildMacSystemPrompt({
      transcript: "Make a new note",
      activeApp: "Notes",
      windowTitle: "Notes",
      axSummary: "",
      layoutOrientation: null,
      hasScreenshot: false,
      stepIndex: 3,
      stepHistory: HISTORY,
    });
    const out = await transport({
      provider: "openai-api",
      model: "gpt-6.1-terra",
      speedMode: "balanced",
      baseUrl: null,
      hasScreenshot: false,
      prompt,
      transcript: "Make a new note",
    });
    expect(out.done).toBe(true);
    expect(out.progressNote).toBe("Note created");
    expect(bodies[0]).toContain("Prior Steps");
    expect(bodies[0]).toContain('\\"done\\": true');
  });
});
