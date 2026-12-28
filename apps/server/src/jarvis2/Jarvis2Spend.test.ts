// @effect-diagnostics nodeBuiltinImport:off -- Temp state dirs for the spend meter and timings log.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_DEFAULT_MONTHLY_SPEND_CAP_USD,
  JARVIS2_MODEL_CATALOG,
  JARVIS2_SPEND_FILE,
  JARVIS2_TIMINGS_FILE,
  applyJarvis2ConfigPatch,
} from "@specweave-studio/shared/jarvis2/protocol";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { buildMacSystemPrompt } from "./Jarvis2Router.ts";
import {
  JARVIS2_IMAGE_TOKEN_CEILING,
  JARVIS2_PLANNER_PRICES,
  JARVIS2_UNKNOWN_IMAGE_TOKEN_CEILING,
  createJarvis2SpendMeter,
  jarvis2CostOf,
  jarvis2ImageTokenCeiling,
  jarvis2ImageTokenCeilingOfBase64,
  jarvis2JpegSizeOf,
  jarvis2PlannerPricesFor,
  jarvis2WorstCallUsd,
  type Jarvis2SpendMeter,
} from "./Jarvis2Spend.ts";
import { createJarvis2TimingsLog } from "./Jarvis2Timings.ts";
import { createLiveJarvis2Transport } from "./Jarvis2Transports.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jarvis2-spend-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const JAN = Date.UTC(2027, 0, 15);
const TERRA = JARVIS2_PLANNER_PRICES["openai-api"]["gpt-6.1-terra"]!;
const ROUTER_PRICES = { inputPerM: 1, outputPerM: 5 };
const FEB = Date.UTC(2027, 1, 1, 0, 0, 1);

const prompt = buildMacSystemPrompt({
  transcript: "Click Add",
  activeApp: "Notes",
  windowTitle: "Draft",
  axSummary: "AXButton Add",
  layoutOrientation: null,
  hasScreenshot: false,
});

function countingFetch(usage: Record<string, number> | null) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ replyText: "Ok.", actions: [] }) } }],
        ...(usage ? { usage } : {}),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const request = {
  provider: "openai-api" as const,
  model: "gpt-6.1-terra",
  speedMode: "balanced" as const,
  baseUrl: null,
  hasScreenshot: false,
  prompt,
  transcript: "Click Add",
};

describe("Jarvis 2 spend meter", () => {
  it("prices each call at its own model's rates", () => {
    expect(jarvis2CostOf(TERRA, 1_000_000, 0)).toBe(1);
    expect(jarvis2CostOf(TERRA, 0, 1_000_000)).toBe(5);
    expect(jarvis2CostOf({ inputPerM: 2, outputPerM: 8 }, 1000, 500)).toBeCloseTo(0.006, 10);
    const text = jarvis2WorstCallUsd({ prices: TERRA, system: "abc", userText: "de", hasImage: false });
    const image = jarvis2WorstCallUsd({ prices: TERRA, system: "abc", userText: "de", hasImage: true });
    expect(image).toBeGreaterThan(text);
    expect(text).toBeGreaterThan(0);
    const astra = jarvis2PlannerPricesFor("openai-api", "gpt-6.3-astra")!;
    expect(
      jarvis2WorstCallUsd({ prices: astra, system: "abc", userText: "de", hasImage: true }),
    ).toBeCloseTo(8 * image, 10);
    // Every metered route's default model has reviewed rates.
    for (const provider of ["openai-api", "openrouter", "anthropic-api"] as const) {
      expect(jarvis2PlannerPricesFor(provider, JARVIS2_MODEL_CATALOG[provider].defaultModel)).not.toBeNull();
    }
    expect(jarvis2PlannerPricesFor("openai-api", "gpt-6.3-astra-preview")).toBeNull();
    expect(jarvis2PlannerPricesFor("openai-api", "toString")).toBeNull();
  });

  it("refuses a model with no reviewed price before any secret read or network call", async () => {
    const stateDir = tempDir();
    const { calls, fetchImpl } = countingFetch({ prompt_tokens: 10, completion_tokens: 5 });
    let secretReads = 0;
    const meter = createJarvis2SpendMeter({ stateDir, nowMs: () => JAN });
    const transport = createLiveJarvis2Transport({
      readSecret: async () => {
        secretReads += 1;
        return "sk-test";
      },
      fetchImpl,
      spend: { meter, capUsd: 100 },
    });
    for (const [provider, model] of [
      ["openai-api", "o9-ultra-vision"],
      ["openrouter", "anthropic/claude-fable-9"],
      ["anthropic-api", "claude-opus-9"],
    ] as const) {
      await expect(transport({ ...request, provider, model })).rejects.toThrow(
        /^unpriced_model:Persi Jarvis did not call .*no reviewed price.*Pick a listed model in Settings > Persi Jarvis/,
      );
    }
    expect(calls).toEqual([]);
    expect(secretReads).toBe(0);
    expect((await meter.month()).reservedUsd).toBe(0);
  });

  it("charges reported usage at the reserved model's rates", async () => {
    const stateDir = tempDir();
    const meter = createJarvis2SpendMeter({ stateDir, nowMs: () => JAN });
    const reported = {
      prompt_tokens: 1000,
      completion_tokens: 100,
    };
    const anthropicFetch = (async () =>
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: JSON.stringify({ replyText: "Ok.", actions: [] }) }],
          usage: { input_tokens: reported.prompt_tokens, output_tokens: reported.completion_tokens },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    const transport = createLiveJarvis2Transport({
      readSecret: async () => "sk-test",
      fetchImpl: anthropicFetch,
      spend: { meter, capUsd: 5 },
    });
    await transport({ ...request, provider: "anthropic-api", model: "claude-opus-5-5" });
    const month = await meter.month();
    expect(month.usd).toBeCloseTo(jarvis2CostOf({ inputPerM: 4, outputPerM: 20 }, 1000, 100), 10);
  });

  it("returns the planner reply when the spend file cannot be saved, and keeps the charge", async () => {
    const stateDir = tempDir();
    // A plain file where the state folder should be: every save fails.
    const blocked = NodePath.join(stateDir, "not-a-dir");
    NodeFS.writeFileSync(blocked, "x");
    const saveErrors: unknown[] = [];
    const meter = createJarvis2SpendMeter({
      stateDir: blocked,
      nowMs: () => JAN,
      onSaveError: (error) => saveErrors.push(error),
    });
    const ok = countingFetch({ prompt_tokens: 1000, completion_tokens: 100 });
    const transport = createLiveJarvis2Transport({
      readSecret: async () => "sk-test",
      fetchImpl: ok.fetchImpl,
      spend: { meter, capUsd: 5 },
    });
    const out = await transport(request);
    expect(out.replyText).toBe("Ok.");
    expect(saveErrors).toHaveLength(1);
    // Not on disk, still counted in the total and held against the cap in this process.
    const held = await meter.month();
    expect(held.usd).toBeCloseTo(jarvis2CostOf(TERRA, 1000, 100), 10);
    expect(held.calls).toBe(1);
    expect(held.reservedUsd).toBe(0);

    // A failed request keeps its own error, not the save failure.
    const failing = (async () => new Response("no", { status: 503 })) as typeof fetch;
    const t2 = createLiveJarvis2Transport({
      readSecret: async () => "sk-test",
      fetchImpl: failing,
      spend: { meter, capUsd: 5 },
    });
    await expect(t2(request)).rejects.toThrow("provider_http_503");

    // A meter that rejects on commit never replaces the reply either.
    const throwing: Jarvis2SpendMeter = {
      ...meter,
      commit: async () => {
        throw new Error("disk full");
      },
    };
    const t3 = createLiveJarvis2Transport({
      readSecret: async () => "sk-test",
      fetchImpl: ok.fetchImpl,
      spend: { meter: throwing, capUsd: 5 },
    });
    expect((await t3(request)).replyText).toBe("Ok.");
  });

  it("writes a charge that could not be saved with the next save that succeeds", async () => {
    const stateDir = tempDir();
    const file = NodePath.join(stateDir, JARVIS2_SPEND_FILE);
    const saveErrors: unknown[] = [];
    const meter = createJarvis2SpendMeter({
      stateDir,
      nowMs: () => JAN,
      onSaveError: (error) => saveErrors.push(error),
    });
    const ok = countingFetch({ prompt_tokens: 1000, completion_tokens: 100 });
    const transport = createLiveJarvis2Transport({
      readSecret: async () => "sk-test",
      fetchImpl: ok.fetchImpl,
      spend: { meter, capUsd: 5 },
    });
    const one = jarvis2CostOf(TERRA, 1000, 100);
    NodeFS.chmodSync(stateDir, 0o500);
    try {
      await transport(request);
    } finally {
      NodeFS.chmodSync(stateDir, 0o700);
    }
    expect(saveErrors).toHaveLength(1);
    expect(NodeFS.existsSync(file)).toBe(false);
    expect((await meter.month()).usd).toBeCloseTo(one, 10);

    await transport(request);
    const saved = JSON.parse(NodeFS.readFileSync(file, "utf8")) as { usd: number; calls: number };
    expect(saved.calls).toBe(2);
    expect(saved.usd).toBeCloseTo(2 * one, 10);
    const month = await meter.month();
    expect(month.usd).toBeCloseTo(2 * one, 10);
    expect(month.calls).toBe(2);
  });

  it("reserves a large screenshot by its pixel area, never under the floor", () => {
    // A minimal JPEG: SOI, then a baseline frame header (SOF0) for 5120x2880.
    const jpeg = (width: number, height: number) =>
      Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03]);
    expect(jarvis2JpegSizeOf(jpeg(5120, 2880))).toEqual({ width: 5120, height: 2880 });
    expect(jarvis2ImageTokenCeilingOfBase64(jpeg(5120, 2880).toString("base64"))).toBe(
      Math.ceil((5120 * 2880) / 400),
    );
    expect(jarvis2ImageTokenCeilingOfBase64(jpeg(800, 600).toString("base64"))).toBe(
      JARVIS2_IMAGE_TOKEN_CEILING,
    );
    expect(jarvis2ImageTokenCeilingOfBase64("bm90IGEganBlZw==")).toBe(
      JARVIS2_UNKNOWN_IMAGE_TOKEN_CEILING,
    );
    const big = jarvis2WorstCallUsd({
      prices: TERRA,
      system: "abc",
      userText: "de",
      hasImage: true,
      imageTokens: jarvis2ImageTokenCeiling({ width: 5120, height: 2880 }),
    });
    const floor = jarvis2WorstCallUsd({ prices: TERRA, system: "abc", userText: "de", hasImage: true });
    expect(big).toBeGreaterThan(floor);
  });

  it("refuses before any network call or secret read when the cap would be passed", async () => {
    const stateDir = tempDir();
    const { calls, fetchImpl } = countingFetch({ prompt_tokens: 10, completion_tokens: 5 });
    let secretReads = 0;
    const readSecret = async () => {
      secretReads += 1;
      return "sk-test";
    };
    const meter = createJarvis2SpendMeter({ stateDir, nowMs: () => JAN });

    const zeroCap = createLiveJarvis2Transport({ readSecret, fetchImpl, spend: { meter, capUsd: 0 } });
    await expect(zeroCap(request)).rejects.toThrow(/^spend_cap_reached:.*\$0/);

    const tinyCap = createLiveJarvis2Transport({
      readSecret,
      fetchImpl,
      spend: { meter, capUsd: 0.0001 },
    });
    await expect(tinyCap(request)).rejects.toThrow(/^spend_cap_reached:Persi Jarvis did not call OpenAI API/);

    const noMeter = createLiveJarvis2Transport({ readSecret, fetchImpl });
    await expect(noMeter({ ...request, provider: "anthropic-api" })).rejects.toThrow(
      /^spend_meter_unavailable:/,
    );

    expect(calls).toEqual([]);
    expect(secretReads).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(stateDir, JARVIS2_SPEND_FILE))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(stateDir, "live-agent-spend.json"))).toBe(false);
  });

  it("charges reported usage, then the whole reservation when no usage is reported", async () => {
    const stateDir = tempDir();
    const meter = createJarvis2SpendMeter({ stateDir, nowMs: () => JAN });
    const reported = countingFetch({ prompt_tokens: 1000, completion_tokens: 100 });
    const t1 = createLiveJarvis2Transport({
      readSecret: async () => "sk-test",
      fetchImpl: reported.fetchImpl,
      spend: { meter, capUsd: 5 },
    });
    const out = await t1(request);
    expect(out.replyText).toBe("Ok.");
    expect(reported.calls).toHaveLength(1);
    const afterOne = await meter.month();
    expect(afterOne.month).toBe("2027-01");
    expect(afterOne.calls).toBe(1);
    expect(afterOne.usd).toBeCloseTo(jarvis2CostOf(TERRA, 1000, 100), 10);
    expect(afterOne.reservedUsd).toBe(0);

    const silent = countingFetch(null);
    const t2 = createLiveJarvis2Transport({
      readSecret: async () => "sk-test",
      fetchImpl: silent.fetchImpl,
      spend: { meter, capUsd: 5 },
    });
    await t2(request);
    const afterTwo = await meter.month();
    expect(afterTwo.calls).toBe(2);
    expect(afterTwo.usd - afterOne.usd).toBeGreaterThan(afterOne.usd);

    // Missing key: nothing sent, nothing charged.
    const noKey = createLiveJarvis2Transport({
      readSecret: async () => null,
      fetchImpl: silent.fetchImpl,
      spend: { meter, capUsd: 5 },
    });
    await expect(noKey(request)).rejects.toThrow("missing_secret:jarvis2-openai-api");
    const afterThree = await meter.month();
    expect(afterThree.calls).toBe(2);
    expect(afterThree.reservedUsd).toBe(0);
  });

  it("leaves the ChatGPT plan and local models unmetered", async () => {
    const stateDir = tempDir();
    const meter = createJarvis2SpendMeter({ stateDir, nowMs: () => JAN });
    const local = countingFetch({ prompt_tokens: 10, completion_tokens: 5 });
    const transport = createLiveJarvis2Transport({
      readSecret: async () => null,
      fetchImpl: local.fetchImpl,
      spend: { meter, capUsd: 0 },
    });
    await transport({ ...request, provider: "local-openai-compatible", model: "llama" });
    expect(local.calls).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(stateDir, JARVIS2_SPEND_FILE))).toBe(false);
  });

  it("starts a new month at zero and writes atomically without temp leftovers", async () => {
    const stateDir = tempDir();
    let now = JAN;
    const meter = createJarvis2SpendMeter({ stateDir, nowMs: () => now });
    const reserved = await meter.reserve({ provider: "openrouter", prices: ROUTER_PRICES, capUsd: 1, worstUsd: 0.6 });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    const second = await meter.reserve({ provider: "openrouter", prices: ROUTER_PRICES, capUsd: 1, worstUsd: 0.6 });
    expect(second.ok).toBe(false);
    await meter.commit(reserved.reservation, null);
    const file = NodePath.join(stateDir, JARVIS2_SPEND_FILE);
    const saved = JSON.parse(NodeFS.readFileSync(file, "utf8")) as { month: string; usd: number };
    expect(saved).toMatchObject({ month: "2027-01", usd: 0.6 });
    expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
    expect(NodeFS.readdirSync(stateDir)).toEqual([JARVIS2_SPEND_FILE]);

    now = FEB;
    const feb = await meter.month();
    expect(feb).toMatchObject({ month: "2027-02", usd: 0, calls: 0 });
    const again = await meter.reserve({ provider: "openrouter", prices: ROUTER_PRICES, capUsd: 1, worstUsd: 0.6 });
    expect(again.ok).toBe(true);

    // A damaged file fails closed: no reset to $0, and per-token calls are refused.
    NodeFS.writeFileSync(file, "{not json");
    await expect(meter.month()).rejects.toThrow("spend_unreadable");
    const refused = await meter.reserve({ provider: "openrouter", prices: ROUTER_PRICES, capUsd: 1, worstUsd: 0.01 });
    expect(refused).toMatchObject({ ok: false, code: "spend_unreadable" });
    expect(NodeFS.readFileSync(file, "utf8")).toBe("{not json");
  });

  it("keeps per-token spending off by default and validates the editable cap", async () => {
    expect(JARVIS2_DEFAULT_MONTHLY_SPEND_CAP_USD).toBe(0);
    expect(JARVIS2_DEFAULT_CONFIG.monthlySpendCapUsd).toBe(0);
    // A default config refuses a per-token call before any secret read or request.
    const { calls, fetchImpl } = countingFetch({ prompt_tokens: 10, completion_tokens: 5 });
    let secretReads = 0;
    const transport = createLiveJarvis2Transport({
      readSecret: async () => {
        secretReads += 1;
        return "sk-test";
      },
      fetchImpl,
      spend: {
        meter: createJarvis2SpendMeter({ stateDir: tempDir(), nowMs: () => JAN }),
        capUsd: JARVIS2_DEFAULT_CONFIG.monthlySpendCapUsd,
      },
    });
    await expect(transport(request)).rejects.toThrow(
      /^spend_cap_reached:.*monthly spend cap is \$0\. Set a cap in Settings > Persi Jarvis/,
    );
    expect(calls).toEqual([]);
    expect(secretReads).toBe(0);
    const ok = applyJarvis2ConfigPatch(JARVIS2_DEFAULT_CONFIG, { monthlySpendCapUsd: 12.345 }, 0);
    expect(ok.ok && ok.config.monthlySpendCapUsd).toBe(12.35);
    const zero = applyJarvis2ConfigPatch(JARVIS2_DEFAULT_CONFIG, { monthlySpendCapUsd: 0 }, 0);
    expect(zero.ok && zero.config.monthlySpendCapUsd).toBe(0);
    for (const bad of [-1, Number.NaN, 1_000_000]) {
      const res = applyJarvis2ConfigPatch(JARVIS2_DEFAULT_CONFIG, { monthlySpendCapUsd: bad }, 0);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("invalid_spend_cap");
    }
  });
});

describe("Jarvis 2 timings log", () => {
  it("keeps the newest lines only and writes no content", async () => {
    const stateDir = tempDir();
    const log = createJarvis2TimingsLog({ stateDir, nowMs: () => JAN, maxLines: 5 });
    for (let i = 0; i < 8; i += 1) {
      const written = await log.append({
        turnId: `t${i}`,
        status: "completed_planned",
        captureMs: 10 + i,
        plannerMs: 100 + i,
        totalMs: 200 + i,
        speechMs: 50,
        transcript: "type my password hunter2",
        replyText: "Typed your password",
        actions: [
          {
            id: "a1",
            kind: "type_text",
            decision: "auto",
            ok: true,
            classifyMs: 1,
            executeMs: 30,
            text: "hunter2",
            label: "Password field",
          },
          { id: "Secret Draft.txt", kind: "Open TextEdit now", decision: "x y", classifyMs: 1 },
        ],
      });
      expect(written).toBe(true);
    }
    expect(await log.append({ status: "x" })).toBe(false);
    const file = NodePath.join(stateDir, JARVIS2_TIMINGS_FILE);
    const lines = NodeFS.readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(5);
    expect(JSON.parse(lines[0]!).turnId).toBe("t3");
    const text = NodeFS.readFileSync(file, "utf8");
    for (const word of ["hunter2", "password", "Password", "Secret", "TextEdit", "transcript", "replyText", "label"]) {
      expect(text).not.toContain(word);
    }
    expect(NodeFS.readdirSync(stateDir)).toEqual([JARVIS2_TIMINGS_FILE]);

    const summary = await log.summary();
    expect(summary.total.count).toBe(5);
    expect(summary.total.p50Ms).toBe(205);
    expect(summary.total.p90Ms).toBe(207);
    expect(summary.action.count).toBe(10);
    expect(summary.speech.p50Ms).toBe(50);
  });
});
