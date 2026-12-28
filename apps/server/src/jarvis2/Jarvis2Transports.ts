// @effect-diagnostics nodeBuiltinImport:off -- Spawns local read-only codex app-server for machine subscription planning.
// @effect-diagnostics globalTimers:off -- Hard deadline timers bound subprocess and network calls.
/**
 * Live replaceable provider transports for Jarvis 2 (server-side, completely separate from liveAgent).
 *
 * - Planner providers: machine-chatgpt-codex (local codex app-server on user's ChatGPT plan,
 *   refusing API key billing, disabling user MCP servers/hooks/plugins/web search, guarding
 *   stdin EPIPE, and failing on any unexpected tool item), openai-api, openrouter,
 *   anthropic-api (refusing consumer Claude subscription tunneling), and
 *   local-openai-compatible (loopback Ollama/LM Studio/MLX only).
 * - Voice cloud providers (opt-in only, isolated jarvis2-* secret slots, zero silent paid fallback):
 *   elevenlabs-tts, openai-tts.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

import {
  JARVIS2_MODEL_CATALOG,
  type Jarvis2Config,
  type Jarvis2SecretSlot,
} from "@specweave-studio/shared/jarvis2/protocol";
import { parseJarvis2PlannerJson } from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import type { Jarvis2PlannerTransport } from "./Jarvis2Router.ts";
import {
  JARVIS2_SPEND_REFUSAL_PREFIX,
  isJarvis2MeteredProvider,
  JARVIS2_PLANNER_PRICES,
  jarvis2PlannerPricesFor,
  jarvis2WorstCallUsd,
  type Jarvis2SpendMeter,
  type Jarvis2TokenUsage,
} from "./Jarvis2Spend.ts";

const PLANNER_TIMEOUT_MS = 20_000;
const DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:11434/v1";

const JSON_RESPONSE_FORMAT_INSTRUCTIONS = [
  'Return strictly valid JSON with shape: {"replyText": "<under 15 words>", "actions": [{"id": "s1", "kind": "open_app|focus_app|click|type_text|hotkey|scroll|navigate_persi|move_pointer|drag|draw|open_url|open_path", "targetApp": "...", "label": "...", "text": "...", "hotkey": "...", "x": 0, "y": 0, "deltaX": 0, "deltaY": 0, "toX": 0, "toY": 0, "points": [{"x": 0, "y": 0}], "url": "https://...", "path": "/absolute/path", "irreversibleHint": false, "destination": "<navigate_persi only: a destination id from the Persi list>"}], "done": true, "progressNote": "<short note on progress>"}',
  "move_pointer uses x, y. drag presses at x, y and releases at toX, toY inside one app. draw is one stroke of 2 to 200 points in a drawing canvas. Give gesture coordinates like click coordinates. open_url opens an https address in the default browser. open_path opens a file or folder inside the user's home in its default app; open apps with open_app, never by path.",
  "Only emit executable Mac primitives grounded in the visible screenshot or AX summary. Always include a descriptive label on clicks, and set irreversibleHint=true for sending, deleting, paying, submitting auth, or changing settings. If no action is needed, return an empty actions array.",
  "navigate_persi takes only destination (an id from the Persi destination list, never a path or link) and must be the last action.",
].join("\n");

// Strict item allowlist (matching legacy read-only guard): any tool/command/MCP item fails immediately.
const ALLOWED_CODEX_ITEM_TYPES = new Set<string>(["userMessage", "agentMessage", "reasoning"]);

function buildPlannerMessages(input: {
  readonly stablePrefix: string;
  readonly dynamicContext: string;
  readonly transcript: string;
}) {
  return {
    system: `${input.stablePrefix}\n${JSON_RESPONSE_FORMAT_INSTRUCTIONS}`,
    userText: `${input.dynamicContext}\nUser Request: ${input.transcript}`,
  };
}

export interface Jarvis2TransportDeps {
  readonly readSecret: (slot: Jarvis2SecretSlot) => Promise<string | null>;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly codexBinary?: string;
  /**
   * The monthly meter and cap for per-token providers (OpenAI API, OpenRouter, Anthropic API).
   * Without it those providers refuse before any network call.
   */
  readonly spend?: { readonly meter: Jarvis2SpendMeter; readonly capUsd: number };
}

interface Jarvis2ChatReply {
  readonly text: string;
  readonly usage: Jarvis2TokenUsage | null;
}

function tokenCount(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

/** OpenAI-style `usage.prompt_tokens` / `completion_tokens`, or null when not reported. */
function openAiUsageOf(data: unknown): Jarvis2TokenUsage | null {
  const usage = (data as { readonly usage?: Record<string, unknown> } | null)?.usage;
  const inputTokens = tokenCount(usage?.prompt_tokens);
  const outputTokens = tokenCount(usage?.completion_tokens);
  return inputTokens === null || outputTokens === null ? null : { inputTokens, outputTokens };
}

/** Anthropic `usage.input_tokens` (+ cache tokens) / `output_tokens`, or null when not reported. */
function anthropicUsageOf(data: unknown): Jarvis2TokenUsage | null {
  const usage = (data as { readonly usage?: Record<string, unknown> } | null)?.usage;
  const input = tokenCount(usage?.input_tokens);
  const outputTokens = tokenCount(usage?.output_tokens);
  if (input === null || outputTokens === null) return null;
  const cacheWrite = tokenCount(usage?.cache_creation_input_tokens) ?? 0;
  const cacheRead = tokenCount(usage?.cache_read_input_tokens) ?? 0;
  return { inputTokens: input + cacheWrite + cacheRead, outputTokens };
}

function buildMinimalSubprocessEnv(
  hostEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USER", "TMPDIR"] as const) {
    const val = hostEnv?.[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Non-spending check that detects whether local `codex` CLI is available on PATH.
 */
export async function probeLocalCodexBinary(
  binary = "codex",
  hostEnv?: Readonly<Record<string, string | undefined>>,
): Promise<{
  readonly installed: boolean;
  readonly version: string | null;
}> {
  const env = buildMinimalSubprocessEnv(hostEnv);
  return await new Promise((resolve) => {
    NodeChildProcess.execFile(
      binary,
      ["--version"],
      { timeout: 3_000, ...(Object.keys(env).length > 0 ? { env } : {}) },
      (err, stdout) => {
        if (err) {
          resolve({ installed: false, version: null });
          return;
        }
        const line = String(stdout).trim().split(/\r?\n/)[0] ?? "";
        resolve({ installed: line.length > 0, version: line || null });
      },
    );
  });
}

async function runOpenAiStyleChat(input: {
  readonly url: string;
  readonly apiKey: string | null;
  readonly model: string;
  readonly system: string;
  readonly userText: string;
  readonly screenshotBase64?: string | undefined;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly fetchImpl: typeof fetch;
}): Promise<Jarvis2ChatReply> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PLANNER_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...input.extraHeaders,
    };
    if (input.apiKey !== null) {
      headers.Authorization = `Bearer ${input.apiKey}`;
    }
    const content: unknown[] = [{ type: "text", text: input.userText }];
    if (input.screenshotBase64 !== undefined && input.screenshotBase64.length > 0) {
      content.push({
        type: "image_url",
        image_url: { url: `data:image/jpeg;base64,${input.screenshotBase64}` },
      });
    }
    const res = await input.fetchImpl(input.url, {
      method: "POST",
      headers,
      redirect: "error",
      credentials: "omit",
      signal: controller.signal,
      body: JSON.stringify({
        model: input.model,
        max_tokens: 512,
        messages: [
          { role: "system", content: input.system },
          { role: "user", content },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`provider_http_${res.status}`);
    }
    const data = (await res.json()) as {
      readonly choices?: ReadonlyArray<{ readonly message?: { readonly content?: unknown } }>;
    };
    const rawContent = data.choices?.[0]?.message?.content;
    return {
      text: typeof rawContent === "string" ? rawContent : "",
      usage: openAiUsageOf(data),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function runAnthropicMessages(input: {
  readonly apiKey: string;
  readonly model: string;
  readonly system: string;
  readonly userText: string;
  readonly screenshotBase64?: string | undefined;
  readonly fetchImpl: typeof fetch;
}): Promise<Jarvis2ChatReply> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PLANNER_TIMEOUT_MS);
  try {
    const content: unknown[] = [];
    if (input.screenshotBase64 !== undefined && input.screenshotBase64.length > 0) {
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: "image/jpeg",
          data: input.screenshotBase64,
        },
      });
    }
    content.push({ type: "text", text: input.userText });
    const res = await input.fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": input.apiKey,
        "anthropic-version": "2023-06-01",
      },
      redirect: "error",
      credentials: "omit",
      signal: controller.signal,
      body: JSON.stringify({
        model: input.model,
        max_tokens: 512,
        system: input.system,
        messages: [{ role: "user", content }],
      }),
    });
    if (!res.ok) {
      throw new Error(`anthropic_http_${res.status}`);
    }
    const data = (await res.json()) as {
      readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
    };
    return {
      text:
      data.content
        ?.filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text ?? "")
          .join("\n") ?? "",
      usage: anthropicUsageOf(data),
    };
  } finally {
    clearTimeout(timer);
  }
}

const CODEX_READ_ONLY_ARGS = [
  "app-server",
  "--listen",
  "stdio://",
  "--disable",
  "hooks",
  "--disable",
  "apps",
  "--disable",
  "plugins",
  "--disable",
  "remote_plugin",
  "--disable",
  "shell_tool",
  "--disable",
  "unified_exec",
  "--disable",
  "js_repl",
  "--disable",
  "code_mode",
  "--disable",
  "computer_use",
  "--disable",
  "browser_use",
  "--disable",
  "view_image",
  "--enable",
  "skip_host_skill_discovery",
  "-c",
  'web_search="disabled"',
  "-c",
  "analytics.enabled=false",
  "-c",
  "check_for_update_on_startup=false",
  "-c",
  "project_doc_max_bytes=0",
  "-c",
  "skills.include_instructions=false",
  "-c",
  "skills.bundled.enabled=false",
] as const;

/**
 * Runs one isolated ephemeral read-only planning turn through the user's machine-connected
 * ChatGPT / Codex CLI sign-in. Explicitly verifies ChatGPT subscription auth (refuses API-key
 * billing), disables user MCP servers, hooks, plugins, and web search, guards stdin against
 * EPIPE crashes, rejects any unexpected tool execution item, and terminates immediately after.
 */
async function runCodexSubscriptionTurn(input: {
  readonly binary: string;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly model: string;
  readonly speedMode: Jarvis2Config["speedMode"];
  readonly system: string;
  readonly userText: string;
  readonly screenshotBase64?: string | undefined;
}): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    // Never leak OPENAI_API_KEY into the subscription planner process.
    const env = buildMinimalSubprocessEnv(input.hostEnv);
    const child = NodeChildProcess.spawn(input.binary, [...CODEX_READ_ONLY_ARGS], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });

    let settled = false;
    let reqId = 0;
    let threadId = "";
    let collectedText = "";
    const pending = new Map<
      number,
      { resolve: (val: unknown) => void; reject: (err: Error) => void }
    >();

    const cleanup = () => {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGTERM");
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const [id, entry] of pending.entries()) {
        pending.delete(id);
        entry.reject(err);
      }
      cleanup();
      reject(err);
    };

    const succeed = (text: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(text);
    };

    // Guard stdin against async EPIPE if Codex exits while a large screenshot is being written.
    child.stdin.on("error", (err) => {
      fail(new Error(`codex_stdin_error:${err.message}`));
    });
    child.stderr.on("data", () => {
      // Drain stderr so child never blocks on pipe buffer.
    });

    const timer = setTimeout(() => {
      fail(new Error("codex_plan_timeout"));
    }, PLANNER_TIMEOUT_MS);

    const sendRpc = (method: string, params: Record<string, unknown>) =>
      new Promise<unknown>((res, rej) => {
        if (settled || child.killed || child.exitCode !== null || child.stdin.destroyed) {
          rej(new Error("codex_process_closed"));
          return;
        }
        const id = ++reqId;
        pending.set(id, { resolve: res, reject: rej });
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        } catch (err) {
          pending.delete(id);
          rej(err instanceof Error ? err : new Error(String(err)));
        }
      });

    const rl = NodeReadline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const handler = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error !== undefined) {
          handler.reject(new Error(`codex_rpc_error:${JSON.stringify(msg.error)}`));
        } else {
          handler.resolve(msg.result);
        }
        return;
      }
      const method = typeof msg.method === "string" ? msg.method : "";
      const params =
        typeof msg.params === "object" && msg.params !== null
          ? (msg.params as Record<string, unknown>)
          : {};
      if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
        collectedText += params.delta;
      } else if (method === "item/started" || method === "item/completed") {
        const item = params.item as { type?: string; text?: string } | undefined;
        if (typeof item?.type === "string" && !ALLOWED_CODEX_ITEM_TYPES.has(item.type)) {
          fail(new Error(`codex_unexpected_tool_item:${item.type}`));
          return;
        }
        if (
          method === "item/completed" &&
          item?.type === "agentMessage" &&
          typeof item.text === "string" &&
          item.text.length > 0
        ) {
          collectedText = item.text;
        }
      } else if (method === "turn/completed") {
        const turn = params.turn as
          | {
              readonly status?: string;
              readonly error?: unknown;
              readonly items?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
            }
          | undefined;
        if (
          turn?.error !== undefined &&
          turn.error !== null
        ) {
          fail(new Error(`codex_turn_error:${JSON.stringify(turn.error)}`));
          return;
        }
        if (
          typeof turn?.status === "string" &&
          turn.status !== "completed"
        ) {
          fail(new Error(`codex_turn_${turn.status}`));
          return;
        }
        if (Array.isArray(turn?.items)) {
          for (const item of turn.items) {
            if (typeof item.type === "string" && !ALLOWED_CODEX_ITEM_TYPES.has(item.type)) {
              fail(new Error(`codex_unexpected_tool_item:${item.type}`));
              return;
            }
            if (
              collectedText.trim().length === 0 &&
              item.type === "agentMessage" &&
              typeof item.text === "string" &&
              item.text.length > 0
            ) {
              collectedText = item.text;
            }
          }
        }
        if (collectedText.trim().length === 0) {
          fail(new Error("codex_empty_reply"));
          return;
        }
        succeed(collectedText);
      }
    });

    child.on("error", (err) => fail(err));
    child.on("exit", (code) => {
      if (!settled) {
        fail(new Error(`codex_exited_${code ?? "signal"}`));
      }
    });

    void (async () => {
      try {
        await sendRpc("initialize", {
          clientInfo: { name: "persi-jarvis2", version: "0.2.0-preview" },
          capabilities: { experimentalApi: true },
        });
        const [acct, cfg] = await Promise.all([
          sendRpc("account/read", {}) as Promise<{
            readonly account?: { readonly type?: string };
          }>,
          sendRpc("config/read", { includeLayers: false }).then(
            (v) =>
              v as {
                readonly config?: {
                  readonly mcp_servers?: Readonly<Record<string, unknown>>;
                };
              } | null,
            (err) => {
              throw new Error(
                `codex_config_read_failed:${err instanceof Error ? err.message : String(err)}`,
              );
            },
          ),
        ]);
        if (acct.account?.type !== "chatgpt") {
          fail(new Error("codex_requires_chatgpt_plan_signin"));
          return;
        }
        if (cfg === null || cfg === undefined || typeof cfg !== "object") {
          fail(new Error("codex_config_read_failed:empty_config"));
          return;
        }
        const configOverrides: Record<string, unknown> = {
          web_search: "disabled",
        };
        const mcpServers = cfg.config?.mcp_servers;
        if (mcpServers && typeof mcpServers === "object") {
          for (const name of Object.keys(mcpServers)) {
            if (name.includes(".")) {
              fail(
                new Error(
                  `codex_mcp_server_name_contains_dot:${name}:rename this MCP server in ~/.codex/config.toml to remove dots before using Persi Jarvis`,
                ),
              );
              return;
            }
            configOverrides[`mcp_servers.${name}.enabled`] = false;
          }
        }
        const started = (await sendRpc("thread/start", {
          model: input.model,
          sandbox: "read-only",
          approvalPolicy: "never",
          ephemeral: true,
          config: configOverrides,
          baseInstructions: input.system,
          ...(input.speedMode === "ultra-fast" ? { serviceTier: "fast" } : {}),
        })) as { readonly thread?: { readonly id?: string } };
        threadId = started.thread?.id ?? "";
        if (!threadId) {
          fail(new Error("codex_thread_start_failed"));
          return;
        }
        const turnInput: unknown[] = [{ type: "text", text: input.userText }];
        if (input.screenshotBase64 !== undefined && input.screenshotBase64.length > 0) {
          turnInput.push({
            type: "image",
            url: `data:image/jpeg;base64,${input.screenshotBase64}`,
          });
        }
        await sendRpc("turn/start", {
          threadId,
          effort: "low",
          input: turnInput,
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}

export function createLiveJarvis2Transport(deps: Jarvis2TransportDeps): Jarvis2PlannerTransport {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const codexBinary = deps.codexBinary ?? "codex";

  return async (request) => {
    const desc = JARVIS2_MODEL_CATALOG[request.provider];
    if (desc.status === "blocked_tos") {
      throw new Error("blocked_tos");
    }
    const { system, userText } = buildPlannerMessages({
      stablePrefix: request.prompt.stablePrefix,
      dynamicContext: request.prompt.dynamicContext,
      transcript: request.transcript,
    });

    if (isJarvis2MeteredProvider(request.provider)) {
      return await runMeteredPlannerCall({
        provider: request.provider,
        model: request.model,
        system,
        userText,
        screenshotBase64: request.screenshotBase64,
        deps,
        fetchImpl,
      });
    }

    let rawText = "";
    switch (request.provider) {
      case "machine-chatgpt-codex": {
        rawText = await runCodexSubscriptionTurn({
          binary: codexBinary,
          ...(deps.hostEnv !== undefined ? { hostEnv: deps.hostEnv } : {}),
          model: request.model,
          speedMode: request.speedMode,
          system,
          userText,
          screenshotBase64: request.screenshotBase64,
        });
        break;
      }
      case "local-openai-compatible": {
        const base = (request.baseUrl ?? DEFAULT_LOCAL_BASE_URL).replace(/\/+$/, "");
        rawText = (
          await runOpenAiStyleChat({
          url: `${base}/chat/completions`,
          apiKey: null,
          model: request.model,
          system,
          userText,
          screenshotBase64: request.screenshotBase64,
          fetchImpl,
          })
        ).text;
        break;
      }
      case "claude-code-subscription":
        throw new Error("blocked_tos");
    }

    return parseJarvis2PlannerJson(rawText);
  };
}

/**
 * One per-token planner call: the monthly cap is checked and the worst case reserved before the
 * secret is read or any request is sent; the reported usage (or, when none, the whole
 * reservation) is charged afterwards, also when the call fails after it may have been billed.
 */
async function runMeteredPlannerCall(input: {
  readonly provider: "openai-api" | "openrouter" | "anthropic-api";
  readonly model: string;
  readonly system: string;
  readonly userText: string;
  readonly screenshotBase64: string | undefined;
  readonly deps: Jarvis2TransportDeps;
  readonly fetchImpl: typeof fetch;
}) {
  const { provider, deps } = input;
  if (deps.spend === undefined) {
    throw new Error(
      `${JARVIS2_SPEND_REFUSAL_PREFIX}Persi Jarvis did not call this per-token provider because its spend meter is unavailable.`,
    );
  }
  const prices = jarvis2PlannerPricesFor(provider, input.model);
  if (prices === null) {
    throw new Error(
      `${JARVIS2_SPEND_REFUSAL_PREFIX}Persi Jarvis 2 did not call ${JARVIS2_MODEL_CATALOG[provider].label}: it has no reviewed price for the model "${input.model}", so it cannot keep your spend cap. Pick a listed model in Settings > Persi Jarvis: ${Object.keys(JARVIS2_PLANNER_PRICES[provider]).join(", ")}.`,
    );
  }
  const worstUsd = jarvis2WorstCallUsd({
    prices,
    system: input.system,
    userText: input.userText,
    hasImage: input.screenshotBase64 !== undefined && input.screenshotBase64.length > 0,
  });
  const reserved = await deps.spend.meter.reserve({
    provider,
    prices,
    capUsd: deps.spend.capUsd,
    worstUsd,
  });
  if (!reserved.ok) {
    throw new Error(`${JARVIS2_SPEND_REFUSAL_PREFIX}${reserved.message}`);
  }
  let reply: Jarvis2ChatReply | null = null;
  let sent = false;
  try {
    const slot =
      provider === "openai-api"
        ? "jarvis2-openai-api"
        : provider === "openrouter"
          ? "jarvis2-openrouter"
          : "jarvis2-anthropic-api";
    const key = await deps.readSecret(slot);
    if (!key) throw new Error(`missing_secret:${slot}`);
    sent = true;
    reply =
      provider === "anthropic-api"
        ? await runAnthropicMessages({
            apiKey: key,
            model: input.model,
            system: input.system,
            userText: input.userText,
            screenshotBase64: input.screenshotBase64,
            fetchImpl: input.fetchImpl,
          })
        : await runOpenAiStyleChat({
            url:
              provider === "openai-api"
                ? "https://api.openai.com/v1/chat/completions"
                : "https://openrouter.ai/api/v1/chat/completions",
            apiKey: key,
            model: input.model,
            system: input.system,
            userText: input.userText,
            screenshotBase64: input.screenshotBase64,
            ...(provider === "openrouter" ? { extraHeaders: { "X-Title": "Persi Jarvis" } } : {}),
            fetchImpl: input.fetchImpl,
          });
  } finally {
    // Settling the meter never replaces the planner's reply or its original error.
    try {
      if (sent) {
        // A request that left this machine may have been billed: charge what it reports, or all of it.
        await deps.spend.meter.commit(reserved.reservation, reply?.usage ?? null);
      } else {
        // Nothing was sent (no key): release the reservation at no charge.
        await deps.spend.meter.release(reserved.reservation);
      }
    } catch {
      // The meter keeps an unsaved charge in memory; nothing more to do here.
    }
  }
  return parseJarvis2PlannerJson(reply?.text ?? "");
}

export async function synthesizeJarvis2CloudVoice(input: {
  readonly provider: "elevenlabs-tts" | "openai-tts";
  readonly text: string;
  readonly voiceName: string | null;
  readonly readSecret: (slot: Jarvis2SecretSlot) => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
}): Promise<
  | { readonly ok: true; readonly mimeType: string; readonly audioBase64: string }
  | { readonly ok: false; readonly error: string }
> {
  const fetchImpl = input.fetchImpl ?? fetch;
  if (input.provider === "openai-tts") {
    const key = await input.readSecret("jarvis2-openai-tts");
    if (!key) return { ok: false, error: "missing_secret:jarvis2-openai-tts" };
    const res = await fetchImpl("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      redirect: "error",
      credentials: "omit",
      body: JSON.stringify({
        model: "gpt-4o-mini-tts",
        voice: input.voiceName || "alloy",
        input: input.text,
      }),
    });
    if (!res.ok) return { ok: false, error: `openai_tts_http_${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    return { ok: true, mimeType: "audio/mpeg", audioBase64: buf.toString("base64") };
  }

  const key = await input.readSecret("jarvis2-elevenlabs-tts");
  if (!key) return { ok: false, error: "missing_secret:jarvis2-elevenlabs-tts" };
  const voiceId = input.voiceName || "21m00Tcm4TlvDq8ikWAM";
  const res = await fetchImpl(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "xi-api-key": key },
      redirect: "error",
      credentials: "omit",
      body: JSON.stringify({ text: input.text, model_id: "eleven_flash_v2_5" }),
    },
  );
  if (!res.ok) return { ok: false, error: `elevenlabs_http_${res.status}` };
  const buf = Buffer.from(await res.arrayBuffer());
  return { ok: true, mimeType: "audio/mpeg", audioBase64: buf.toString("base64") };
}
