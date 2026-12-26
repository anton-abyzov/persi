/**
 * The plan adapter's warm threads, rotation, streamed lines, tiers and model list, against a
 * scripted app-server on an in-memory transport. Nothing here starts Codex or reaches a network.
 */
import { describe, expect, it, vi } from "@effect/vitest";

import { parseCommandLine } from "@specweave-studio/shared/liveAgent/commandLines";
import { voiceCodexTested } from "@specweave-studio/shared/liveAgent/planStatus";

import {
  CodexPlanClient,
  LANE_IDLE_MS,
  MAX_PLAN_CHECKS,
  MAX_UNUSED_WARMUPS,
  MAX_WARM_FAILURES,
  LIMIT_READING_FRESH_MS,
  REFUSAL_RETRY_MS,
  STILL_SERVED_MS,
  WARMUP_TEXT,
  codexArgs,
  mcpServerNames,
  codexVersion,
  limitOf,
  planCodexBinary,
  resolvePlanTier,
  testedCodexRelease,
  testedCodexVersion,
  type CodexOpen,
  type CodexRunOptions,
} from "./codexPlan.ts";
import { LOOK_TOOL, MAX_OPEN_CONTEXT_TOKENS, OPEN_FOLLOW_UP_MS } from "./codexOpenTurn.ts";
import type { PlannerEvent } from "./stream.ts";
import { planModelsOf } from "../LiveAgentPlan.ts";
import { resolveCodexReleaseAsset } from "../../provider/CodexInstallation.ts";

const USER_AGENT =
  "persi_live_agent/0.177.3 (Mac OS 27.2.1; arm64) unknown (persi_live_agent; 1.0.0)";
/** A tested client's `config/read` under the plan's arguments: every strict setting read back. */
const STRICT_CONFIG = {
  model_provider: "openai",
  forced_login_method: "chatgpt",
  web_search: "disabled",
  project_doc_max_bytes: 0,
  check_for_update_on_startup: false,
  analytics: { enabled: false },
  skills: { include_instructions: false, bundled: { enabled: false } },
  mcp_servers: {},
  features: Object.fromEntries(
    codexArgs().flatMap((arg) => {
      const key = /^features\.(\w+)=false$/.exec(arg)?.[1];
      return key === undefined ? [] : [[key, false]];
    }),
  ),
};
const MODEL = "gpt-6.1-terra";
const SYSTEM = "fixed system text";

interface Rpc {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

/** A turn the stub started; `script` messages go out at once, or later through `finish`. */
interface StartedTurn {
  readonly thread: string;
  readonly turn: string;
  readonly params: Record<string, unknown>;
  readonly warmup: boolean;
}

type Script = (turn: StartedTurn) => readonly unknown[] | null;

const MODELS = [
  {
    model: MODEL,
    displayName: "GPT-6.1 Terra",
    inputModalities: ["text", "image"],
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
    serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed" }],
  },
  {
    model: "gpt-6.3-astra",
    displayName: "GPT-6.3-Astra",
    inputModalities: ["text", "image", "audio"],
    supportedReasoningEfforts: [{ reasoningEffort: "low" }],
    serviceTiers: [],
  },
  {
    model: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    inputModalities: ["text", "image"],
    supportedReasoningEfforts: [{ reasoningEffort: "low" }],
  },
  {
    model: "gpt-text-only",
    inputModalities: ["text"],
    supportedReasoningEfforts: [{ reasoningEffort: "low" }],
  },
  {
    model: "gpt-hidden",
    hidden: true,
    inputModalities: ["text", "image"],
    supportedReasoningEfforts: [{ reasoningEffort: "low" }],
  },
];

/** Set as the limits value to make `account/rateLimits/read` answer an error. */
const READ_FAILS = Symbol("read fails");

function appServer(
  options: {
    readonly warmup?: Script;
    readonly screen?: Script;
    readonly models?: readonly unknown[];
    /** Hold `thread/start` replies until `releaseThreads`. */
    readonly holdThreads?: boolean;
    /** Starts isolated threads and says so, as 0.179.0 and later do; `error` refuses them. */
    readonly isolates?: boolean | "error";
    /** The `account/read` reply; a test may change it between checks. */
    readonly account?: { value: unknown };
    /** The `account/rateLimits/read` reply; a test may change it between reads. */
    readonly limits?: { value: unknown };
  } = {},
) {
  const seen: Rpc[] = [];
  const turns: StartedTurn[] = [];
  /** Waiters for the next request of a method. */
  const waiters: { method: string; resolve: (rpc: Rpc) => void }[] = [];
  const heldThreads: (() => void)[] = [];
  let threads = 0;
  let turnCount = 0;
  let processes = 0;
  let emit: (message: unknown) => void = () => undefined;
  let closed: () => void = () => undefined;
  const models = { data: options.models ?? MODELS };
  const open: CodexOpen = ({ line, closed: onClosed }) => {
    processes += 1;
    let alive = true;
    emit = (message) => {
      if (alive) line(JSON.stringify(message));
    };
    closed = () => {
      if (!alive) return;
      alive = false;
      onClosed();
    };
    return {
      close: () => closed(),
      write: (text) => {
        const rpc = JSON.parse(text) as Rpc;
        seen.push(rpc);
        for (const waiter of waiters.filter((each) => each.method === rpc.method)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(rpc);
        }
        if (rpc.id === undefined || rpc.method === undefined) return;
        if (rpc.method === "thread/start") {
          const isolated = rpc.params!.isolatedDynamicTools === true;
          if (isolated && options.isolates === "error") {
            emit({ id: rpc.id, error: { code: -32600, message: "unknown field" } });
            return;
          }
          threads += 1;
          const reply = {
            id: rpc.id,
            result: {
              model: rpc.params!.model,
              modelProvider: "openai",
              thread: { id: `th-${threads}` },
              ...(isolated && options.isolates ? { isolatedDynamicTools: true } : {}),
            },
          };
          if (options.holdThreads) heldThreads.push(() => emit(reply));
          else emit(reply);
          return;
        }
        if (rpc.method === "turn/start") {
          turnCount += 1;
          const input = rpc.params!.input as { type: string; text?: string }[];
          const started: StartedTurn = {
            thread: rpc.params!.threadId as string,
            turn: `tu-${turnCount}`,
            params: rpc.params!,
            warmup: input.length === 1 && input[0]!.text === WARMUP_TEXT,
          };
          turns.push(started);
          emit({
            id: rpc.id,
            result: { turn: { id: started.turn, status: "inProgress", items: [] } },
          });
          const script = started.warmup
            ? (options.warmup ?? answer("done"))
            : (options.screen ?? answer("click 1 2\n"));
          for (const message of script(started) ?? []) emit(message);
          return;
        }
        if (rpc.method === "account/rateLimits/read" && options.limits?.value === READ_FAILS) {
          emit({ id: rpc.id, error: { code: -32603, message: "unavailable" } });
          return;
        }
        const results: Record<string, unknown> = {
          initialize: { userAgent: USER_AGENT },
          "config/read": { config: STRICT_CONFIG },
          "account/read": options.account?.value ?? { account: { type: "chatgpt" } },
          "model/list": models,
          "account/rateLimits/read": options.limits?.value ?? {
            rateLimits: { primary: { usedPercent: 40 } },
          },
        };
        emit({ id: rpc.id, result: results[rpc.method!] ?? {} });
      },
    };
  };
  return {
    open,
    seen,
    turns,
    processes: () => processes,
    /** Sends messages as the app-server, for a turn the script held. */
    send: (messages: readonly unknown[]) => {
      for (const message of messages) emit(message);
    },
    releaseThreads: () => {
      for (const release of heldThreads.splice(0)) release();
    },
    crash: () => closed(),
    /** Resolves when the client sends the next request of this method. */
    next: (method: string) => new Promise<Rpc>((resolve) => waiters.push({ method, resolve })),
    methods: (method: string) => seen.filter((rpc) => rpc.method === method),
    unsubscribed: () =>
      seen.filter((rpc) => rpc.method === "thread/unsubscribe").map((rpc) => rpc.params!.threadId),
  };
}

/** One answer item with these deltas, then a completed turn. */
function answer(...deltas: string[]): Script {
  return ({ thread, turn }) => [
    started(thread, turn, "a1", "final_answer"),
    ...deltas.map((delta) => delta_(thread, turn, "a1", delta)),
    completedItem(thread, turn, "a1", "final_answer"),
    turnDone(thread, turn),
  ];
}

const started = (thread: string, turn: string, id: string, phase: string | null) => ({
  method: "item/started",
  params: { threadId: thread, turnId: turn, item: { type: "agentMessage", id, phase, text: "" } },
});
const delta_ = (thread: string, turn: string, itemId: string, delta: string) => ({
  method: "item/agentMessage/delta",
  params: { threadId: thread, turnId: turn, itemId, delta },
});
const completedItem = (thread: string, turn: string, id: string, phase: string | null) => ({
  method: "item/completed",
  params: { threadId: thread, turnId: turn, item: { type: "agentMessage", id, phase, text: "" } },
});
const turnDone = (thread: string, turn: string, status = "completed", error?: unknown) => ({
  method: "turn/completed",
  params: {
    threadId: thread,
    turn: { id: turn, status, ...(error === undefined ? {} : { error }) },
  },
});

const call = (overrides: Partial<{ context: string; jpeg: string; signal: AbortSignal }> = {}) => ({
  model: MODEL,
  system: SYSTEM,
  context: overrides.context ?? "request: open the first mail",
  jpeg: overrides.jpeg ?? "AAAA",
  maxOutputTokens: 600,
  signal: overrides.signal ?? new AbortController().signal,
});

const LINES = { width: 1280, height: 800, elements: [1, 2, 3], grid: false };

async function collect(events: AsyncIterable<PlannerEvent>): Promise<PlannerEvent[]> {
  const out: PlannerEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const texts = (events: readonly PlannerEvent[]) =>
  events.flatMap((event) => (event.type === "text" ? [event.text] : []));

async function opened(stub: ReturnType<typeof appServer>, session = "hands-session-1") {
  const client = new CodexPlanClient(stub.open, "/Users/example/plan");
  await client.openSession(session, MODEL, SYSTEM);
  await client.warmSettled(session);
  return client;
}

describe("warm threads", () => {
  it("warms one thread when the session opens, with no screen, request or personal data", async () => {
    const stub = appServer();
    const client = await opened(stub);
    expect(client.warmReady("hands-session-1")).toBe(true);
    expect(stub.turns).toHaveLength(1);
    const warm = stub.turns[0]!;
    expect(warm.warmup).toBe(true);
    // Only the fixed text: no image, no context, on the standard tier, model and effort named.
    expect(warm.params).toMatchObject({
      model: MODEL,
      effort: "low",
      serviceTierForTurn: "default",
      input: [{ type: "text", text: WARMUP_TEXT, text_elements: [] }],
    });
    expect(WARMUP_TEXT).not.toMatch(/@|\/Users\/|request:/);
    // No word of it, nor the reply it asks for, parses as a line the desktop would act on.
    for (const word of [WARMUP_TEXT, ...WARMUP_TEXT.split(/[\s:.]+/)].filter(Boolean))
      expect(["note", "prose", "reject"]).toContain(
        parseCommandLine(word, LINES, { grid: false, elements: LINES.elements }).kind,
      );
    // The thread is the same isolated kind every screen turn gets.
    expect(stub.methods("thread/start")[0]!.params).toMatchObject({
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "untrusted",
      baseInstructions: SYSTEM,
      config: { thread_unload_delay_secs: 0, model_reasoning_effort: "low" },
    });
    expect(client.stats).toMatchObject({ warmupsStarted: 1, warmupsReady: 1 });
    // Speech starting again finds it ready: nothing is repeated.
    expect(client.prepare("hands-session-1")).toBe("ready");
    expect(client.prepare("hands-session-1")).toBe("ready");
    expect(stub.turns).toHaveLength(1);
    // A session that is not open warms nothing.
    expect(client.prepare("hands-other-2")).toBe("off");
    expect(stub.turns).toHaveLength(1);
  });

  it("uses each warm thread for one request only, so nothing leaks into a later request", async () => {
    const stub = appServer();
    const client = await opened(stub);
    const first = await collect(
      client.run(call({ context: "request: FIRST-REQUEST", jpeg: "FIRSTJPEG" }), {
        session: "hands-session-1",
      }),
    );
    expect(first.at(-1)).toEqual({ type: "end", reason: "stop" });
    await client.warmSettled("hands-session-1");
    const second = await collect(
      client.run(call({ context: "request: SECOND-REQUEST", jpeg: "SECONDJPEG" }), {
        session: "hands-session-1",
      }),
    );
    expect(second.at(-1)).toEqual({ type: "end", reason: "stop" });
    const screens = stub.turns.filter((turn) => !turn.warmup);
    expect(screens).toHaveLength(2);
    // Both requests ran on warm threads, two different ones, and each thread saw one request.
    expect(client.stats).toMatchObject({ warmTurns: 2, freshTurns: 0 });
    expect(screens[0]!.thread).not.toBe(screens[1]!.thread);
    for (const screen of screens) {
      const onThread = stub.turns.filter((turn) => turn.thread === screen.thread);
      // The warm-up first, then this one request, then nothing.
      expect(onThread.map((turn) => turn.warmup)).toEqual([true, false]);
      expect(stub.unsubscribed()).toContain(screen.thread);
    }
    // The second request carries none of the first one.
    const body = JSON.stringify(screens[1]!.params);
    expect(body).not.toContain("FIRST-REQUEST");
    expect(body).not.toContain("FIRSTJPEG");
    // Every turn names its model, effort and tier.
    for (const screen of screens)
      expect(screen.params).toMatchObject({
        model: MODEL,
        effort: "low",
        serviceTierForTurn: "default",
      });
    // One handshake for the whole session.
    expect(stub.methods("initialize")).toHaveLength(1);
  });

  it("warms a spare while a request runs, and a request with none ready starts a new thread", async () => {
    const stub = appServer({ warmup: () => null });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    const turnSent = stub.next("turn/start");
    await client.openSession("hands-session-1", MODEL, SYSTEM);
    await turnSent;
    // The warm-up is still running: the request does not wait for it.
    expect(client.warmReady("hands-session-1")).toBe(false);
    const events = await collect(client.run(call(), { session: "hands-session-1" }));
    expect(events.at(-1)).toEqual({ type: "end", reason: "stop" });
    expect(client.stats).toMatchObject({ freshTurns: 1, warmTurns: 0, warmupsStarted: 1 });
    // The fresh thread was not the warming one, and only one warm-up ran.
    const screen = stub.turns.find((turn) => !turn.warmup)!;
    const warm = stub.turns.find((turn) => turn.warmup)!;
    expect(screen.thread).not.toBe(warm.thread);
    // The warm-up finishes: that thread waits for the next request.
    stub.send(answer("done")(warm)!);
    await client.warmSettled("hands-session-1");
    expect(client.warmReady("hands-session-1")).toBe(true);
  });

  it("keeps warm-ups within the cap ahead of requests", async () => {
    const stub = appServer();
    const client = await opened(stub);
    for (let index = 0; index < 3; index++) {
      await collect(client.run(call(), { session: "hands-session-1" }));
      await client.warmSettled("hands-session-1");
    }
    // One warm-up per request plus the one ready now.
    expect(client.stats.warmupsStarted).toBe(4);
    expect(client.stats.warmupsStarted).toBeLessThanOrEqual(3 + MAX_UNUSED_WARMUPS);
    expect(client.prepare("hands-session-1")).toBe("ready");
    expect(client.stats.warmupsStarted).toBe(4);
  });

  it("a text-only or another session's call never takes the warm thread", async () => {
    const stub = appServer();
    const client = await opened(stub);
    const { jpeg: _jpeg, ...textOnly } = call();
    await collect(client.run(textOnly, { session: "hands-session-1" }));
    await collect(client.run(call(), { session: "hands-other-2" }));
    await collect(client.run(call()));
    expect(client.stats).toMatchObject({ warmTurns: 0, freshTurns: 3 });
    expect(client.warmReady("hands-session-1")).toBe(true);
  });
});

describe("cancelling and ending", () => {
  it("a session that ends during its warm-up interrupts the turn and keeps no thread", async () => {
    const stub = appServer({ warmup: () => null });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    const turnSent = stub.next("turn/start");
    await client.openSession("hands-session-1", MODEL, SYSTEM);
    await turnSent;
    const warm = stub.turns[0]!;
    client.closeSession("hands-session-1");
    await client.warmSettled("hands-session-1");
    expect(stub.methods("turn/interrupt").map((rpc) => rpc.params)).toEqual([
      { threadId: warm.thread, turnId: warm.turn },
    ]);
    expect(stub.unsubscribed()).toContain(warm.thread);
    // A late completion makes nothing ready and starts no new warm-up.
    stub.send(answer("done")(warm)!);
    expect(client.warmReady("hands-session-1")).toBe(false);
    expect(client.prepare("hands-session-1")).toBe("off");
    expect(client.stats).toMatchObject({ warmupsStarted: 1, warmupsReady: 0, warmupsFailed: 0 });
  });

  it("a thread that starts after the session ended is let go and never warmed", async () => {
    const stub = appServer({ holdThreads: true });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    const threadAsked = stub.next("thread/start");
    await client.openSession("hands-session-1", MODEL, SYSTEM);
    await threadAsked;
    client.closeSession("hands-session-1");
    await client.warmSettled("hands-session-1");
    stub.releaseThreads();
    expect(stub.unsubscribed()).toEqual(["th-1"]);
    expect(stub.turns).toHaveLength(0);
  });

  it("ending the session lets go of the warm thread it holds", async () => {
    const stub = appServer();
    const client = await opened(stub);
    client.closeSession("hands-session-1");
    expect(stub.unsubscribed()).toEqual(["th-1"]);
    // A request after the end does not find it.
    await collect(client.run(call(), { session: "hands-session-1" }));
    expect(client.stats.warmTurns).toBe(0);
  });

  it("a cancelled request on a warm thread is interrupted and its thread let go", async () => {
    const stub = appServer({ screen: () => null });
    const client = await opened(stub);
    const controller = new AbortController();
    const run = client.run(call({ signal: controller.signal }), { session: "hands-session-1" });
    const first = await run.next();
    expect(first.value).toEqual({ type: "headers" });
    controller.abort();
    expect((await run.next()).done).toBe(true);
    const screen = stub.turns.find((turn) => !turn.warmup)!;
    expect(stub.methods("turn/interrupt").map((rpc) => rpc.params)).toContainEqual({
      threadId: screen.thread,
      turnId: screen.turn,
    });
    expect(stub.unsubscribed()).toContain(screen.thread);
  });

  it("a warm thread dies with its process, and the next speech start warms a new one", async () => {
    const stub = appServer();
    const client = await opened(stub);
    stub.crash();
    expect(client.warmReady("hands-session-1")).toBe(false);
    expect(client.prepare("hands-session-1")).toBe("warming");
    await client.warmSettled("hands-session-1");
    expect(client.warmReady("hands-session-1")).toBe(true);
    expect(stub.processes()).toBe(2);
  });

  it("a warm-up that tries a tool is refused and dropped, and warming stops after repeated failures", async () => {
    const tool: Script = ({ thread, turn }) => [
      {
        method: "item/started",
        params: { threadId: thread, turnId: turn, item: { type: "commandExecution", id: "x" } },
      },
    ];
    const stub = appServer({ warmup: tool });
    const client = await opened(stub);
    expect(client.warmReady("hands-session-1")).toBe(false);
    expect(stub.methods("turn/interrupt")).toHaveLength(1);
    expect(stub.unsubscribed()).toEqual(["th-1"]);
    for (let index = 1; index < MAX_WARM_FAILURES; index++) {
      expect(client.prepare("hands-session-1")).toBe("warming");
      await client.warmSettled("hands-session-1");
    }
    expect(client.stats.warmupsFailed).toBe(MAX_WARM_FAILURES);
    expect(client.prepare("hands-session-1")).toBe("off");
    expect(client.stats.warmupsStarted).toBe(MAX_WARM_FAILURES);
  });

  it("a warm-up that meets the plan limit marks it reached and stops warming", async () => {
    const limited: Script = ({ thread, turn }) => [
      turnDone(thread, turn, "failed", { message: "limit", codexErrorInfo: "usageLimitExceeded" }),
    ];
    const stub = appServer({ warmup: limited });
    const client = await opened(stub);
    expect(client.lastLimit()?.reached).toBe(true);
    expect(client.prepare("hands-session-1")).toBe("off");
    expect(client.stats.warmupsStarted).toBe(1);
  });

  it("a spent plan with bought credits left warms nothing and runs no step", async () => {
    const limits = {
      value: {
        rateLimits: {
          primary: { usedPercent: 100 },
          ordinaryUsageAllowed: false,
          credits: { hasCredits: true, balance: "40" },
        },
      } as unknown,
    };
    const stub = appServer({ limits });
    const client = await opened(stub);
    expect(client.lastLimit()?.reached).toBe(true);
    expect(client.prepare("hands-session-1")).toBe("off");
    const events = await collect(client.run(call(), { session: "hands-session-1", lines: LINES }));
    expect(events.at(-1)).toMatchObject({ type: "end", reason: "error" });
    expect(stub.turns).toHaveLength(0);
    expect(client.stats.warmupsStarted).toBe(0);
    // Once the plan resets, the next step reads the limit again and runs, and warming resumes.
    limits.value = { rateLimits: { primary: { usedPercent: 10 } } };
    const after = await collect(client.run(call(), { session: "hands-session-1", lines: LINES }));
    expect(after.at(-1)).toMatchObject({ type: "end", reason: "stop" });
    expect(stub.turns.filter((turn) => !turn.warmup)).toHaveLength(1);
    expect(client.prepare("hands-session-1")).not.toBe("off");
    await client.warmSettled("hands-session-1");
    expect(client.warmReady("hands-session-1")).toBe(true);
  });
});

describe("rate-limit buckets", () => {
  it("an Ultrafast step on a spent plan sends nothing, like any other tier", async () => {
    const limits = { value: { rateLimits: { primary: { usedPercent: 100 } } } as unknown };
    const stub = appServer({ limits });
    const client = await opened(stub);
    const events = await collect(
      client.run(call(), { session: "hands-session-1", lines: LINES, tier: "ultrafast" }),
    );
    expect(events.at(-1)).toMatchObject({ type: "end", reason: "error" });
    expect(stub.turns).toHaveLength(0);
  });

  it("ignores a snapshot for another bucket, read or pushed", async () => {
    const other = { limitId: "codex_other", primary: { usedPercent: 100 } };
    expect(limitOf({ rateLimits: other })).toBeNull();
    expect(limitOf({ rateLimits: { ...other, limitId: "codex" } })?.reached).toBe(true);
    expect(limitOf({ rateLimits: { primary: { usedPercent: 100 } } })?.reached).toBe(true);
    // The Codex bucket still wins over a summary that names another bucket.
    expect(
      limitOf({
        rateLimits: other,
        rateLimitsByLimitId: { codex: { primary: { usedPercent: 20 } } },
      })?.reached,
    ).toBe(false);
    const stub = appServer();
    const client = await opened(stub);
    expect(client.lastLimit()?.reached).toBe(false);
    stub.send([{ method: "account/rateLimits/updated", params: { rateLimits: other } }]);
    expect(client.lastLimit()?.reached).toBe(false);
    stub.send([
      {
        method: "account/rateLimits/updated",
        params: { rateLimits: { ...other, limitId: "codex" } },
      },
    ]);
    expect(client.lastLimit()?.reached).toBe(true);
  });
});

/** A complete reading of a plan at 100% that the backend still allows, with no credits. */
const fullButAllowed = (
  snapshot: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) => ({
  ordinaryUsageAllowed: true,
  ...top,
  rateLimits: {
    limitId: "codex",
    primary: { usedPercent: 100 },
    secondary: null,
    credits: { hasCredits: false, unlimited: false, balance: "0" },
    rateLimitReachedType: null,
    spendControlReached: null,
    ...snapshot,
  },
});

describe("a plan at 100% that OpenAI still serves", () => {
  it("is not reached only when a complete reading proves it", () => {
    expect(limitOf(fullButAllowed())?.reached).toBe(false);
    const credits = { hasCredits: false, unlimited: false, balance: null };
    expect(limitOf(fullButAllowed({ credits }))?.reached).toBe(false);
    expect(limitOf(fullButAllowed({ credits: { ...credits, balance: "0E-10" } }))?.reached).toBe(
      false,
    );
    const { rateLimits } = fullButAllowed();
    expect(
      limitOf({ ordinaryUsageAllowed: true, rateLimitsByLimitId: { codex: rateLimits } })?.reached,
    ).toBe(false);
    for (const top of [
      { ordinaryUsageAllowed: undefined },
      { ordinaryUsageAllowed: null },
      { ordinaryUsageAllowed: false },
    ])
      expect(limitOf(fullButAllowed({}, top))?.reached, JSON.stringify(top)).toBe(true);
    for (const snapshot of [
      { rateLimitReachedType: "rate_limit_reached" },
      { rateLimitReachedType: undefined },
      { spendControlReached: true },
      { ordinaryUsageAllowed: false },
      { credits: null },
      { credits: { ...credits, hasCredits: true } },
      { credits: { ...credits, unlimited: true } },
      { credits: { ...credits, balance: "3" } },
      { credits: { ...credits, balance: "" } },
      { credits: { unlimited: false, balance: null } },
    ])
      expect(limitOf(fullButAllowed(snapshot))?.reached, JSON.stringify(snapshot)).toBe(true);
  });

  it("warms and runs its steps, and a sparse update at 100% does not stop them", async () => {
    const stub = appServer({ limits: { value: fullButAllowed() } });
    const clock = { now: 1_000_000 };
    const client = new CodexPlanClient(stub.open, "/Users/example/plan", () => clock.now);
    await client.openSession("hands-session-1", MODEL, SYSTEM);
    await client.warmSettled("hands-session-1");
    expect(client.warmReady("hands-session-1")).toBe(true);
    const sparse = {
      rateLimits: { limitId: "codex", primary: { usedPercent: 100 }, credits: null },
    };
    const reads = () => stub.methods("account/rateLimits/read").length;
    const before = reads();
    stub.send([{ method: "account/rateLimits/updated", params: sparse }]);
    expect(client.lastLimit()?.reached).toBe(false);
    const step = () => collect(client.run(call(), { session: "hands-session-1", lines: LINES }));
    expect((await step()).at(-1)).toMatchObject({ reason: "stop" });
    expect(reads()).toBe(before);
    // The reading is old now: it is read again before the next screen, not trusted.
    clock.now += LIMIT_READING_FRESH_MS + 1;
    stub.send([{ method: "account/rateLimits/updated", params: sparse }]);
    expect(client.lastLimit()).toBeNull();
    expect((await step()).at(-1)).toMatchObject({ reason: "stop" });
    expect(reads()).toBe(before + 1);
  });

  it("counts as unknown when a sparse update fills a window that had room when it was read", async () => {
    const limits = { value: fullButAllowed({ primary: { usedPercent: 97 } }) as unknown };
    const stub = appServer({ limits });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan", () => 1_000_000);
    expect((await collect(client.run(call()))).at(-1)).toMatchObject({ reason: "stop" });
    limits.value = fullButAllowed({}, { ordinaryUsageAllowed: false });
    stub.send([
      {
        method: "account/rateLimits/updated",
        params: { rateLimits: { limitId: "codex", primary: { usedPercent: 100 } } },
      },
    ]);
    expect(client.lastLimit()).toBeNull();
    expect(await collect(client.run(call()))).toEqual([
      { type: "end", reason: "error", code: "provider_rate_limited" },
    ]);
    expect(stub.turns).toHaveLength(1);
  });

  it.each([
    ["the other window reports next", { primary: { usedPercent: 97 } }, true],
    [
      "the other window was full already",
      { primary: { usedPercent: 97 }, secondary: { usedPercent: 100 } },
      false,
    ],
  ] as const)("stays unknown until a complete reading: %s (2066)", async (_name, first, more) => {
    const limits = { value: fullButAllowed(first) as unknown };
    const stub = appServer({ limits });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan", () => 1_000_000);
    expect((await collect(client.run(call()))).at(-1)).toMatchObject({ reason: "stop" });
    limits.value = fullButAllowed(
      { credits: { hasCredits: true, unlimited: false, balance: "50" } },
      { ordinaryUsageAllowed: false },
    );
    const update = (windows: object) =>
      stub.send([
        {
          method: "account/rateLimits/updated",
          params: { rateLimits: { limitId: "codex", ...windows } },
        },
      ]);
    update({ primary: { usedPercent: 100 } });
    if (more) update({ secondary: { usedPercent: 35 } });
    expect(client.lastLimit()).toBeNull();
    expect(await collect(client.run(call()))).toEqual([
      { type: "end", reason: "error", code: "provider_rate_limited" },
    ]);
    expect(stub.turns).toHaveLength(1);
  });

  it.each([
    ["the plan", { limitId: "codex", primary: { usedPercent: 100 } }],
    [
      "the model's own limit",
      { limitId: "codex_model", limitName: MODEL, primary: { usedPercent: 100 } },
    ],
  ] as const)(
    "sends nothing when %s filled up while the thread started (2066)",
    async (_n, full) => {
      const limits = { value: fullButAllowed({ primary: { usedPercent: 97 } }) as unknown };
      const stub = appServer({ limits, holdThreads: true });
      const client = new CodexPlanClient(stub.open, "/Users/example/plan", () => 1_000_000);
      const asked = stub.next("thread/start");
      const step = collect(client.run(call()));
      await asked;
      limits.value = fullButAllowed({}, { ordinaryUsageAllowed: false });
      stub.send([{ method: "account/rateLimits/updated", params: { rateLimits: full } }]);
      stub.releaseThreads();
      expect(await step).toEqual([{ type: "end", reason: "error", code: "provider_rate_limited" }]);
      expect(stub.turns).toHaveLength(0);
    },
  );

  it("a model's own limit that reset is asked about again, not refused for good (2066)", async () => {
    const full = { limitName: MODEL, primary: { usedPercent: 100 } };
    const plan = (own: object) => ({ ...fullButAllowed(), rateLimitsByLimitId: { own } });
    const limits = { value: plan(full) as unknown };
    const stub = appServer({ limits });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan", () => 1_000_000);
    expect(await collect(client.run(call()))).toEqual([
      { type: "end", reason: "error", code: "provider_rate_limited" },
    ]);
    limits.value = plan({ ...full, primary: { usedPercent: 3 } });
    expect((await collect(client.run(call()))).at(-1)).toMatchObject({ reason: "stop" });
    expect(stub.turns).toHaveLength(1);
  });

  it("is read again before a later step, so credits bought since pay for nothing", async () => {
    const limits = { value: fullButAllowed() as unknown };
    const stub = appServer({ limits });
    const clock = { now: 1_000_000 };
    const client = new CodexPlanClient(stub.open, "/Users/example/plan", () => clock.now);
    const step = () => collect(client.run(call()));
    expect((await step()).at(-1)).toMatchObject({ reason: "stop" });
    limits.value = fullButAllowed(
      { credits: { hasCredits: true, unlimited: false, balance: "50" } },
      { ordinaryUsageAllowed: false },
    );
    clock.now += LIMIT_READING_FRESH_MS + 1;
    expect(await step()).toEqual([{ type: "end", reason: "error", code: "provider_rate_limited" }]);
    // A reading that fails proves nothing either.
    const other = { value: fullButAllowed() as unknown };
    const failing = appServer({ limits: other });
    const second = new CodexPlanClient(failing.open, "/Users/example/plan", () => clock.now);
    await collect(second.run(call()));
    other.value = READ_FAILS;
    clock.now += LIMIT_READING_FRESH_MS + 1;
    expect(await collect(second.run(call()))).toMatchObject([{ code: "provider_unavailable" }]);
    expect([stub.turns.length, failing.turns.length]).toEqual([1, 1]);
  });

  it.each([
    { name: "names a reached limit", update: { rateLimitReachedType: "rate_limit_reached" } },
    { name: "reaches the spend control", update: { spendControlReached: true } },
    {
      name: "shows credits",
      update: {
        primary: { usedPercent: 100 },
        credits: { hasCredits: true, unlimited: false, balance: "9" },
      },
    },
  ])("an update that $name stops the plan, and a later sparse one lifts nothing", async (row) => {
    const limits = { value: fullButAllowed() as unknown };
    const stub = appServer({ limits });
    const client = await opened(stub);
    stub.send([{ method: "account/rateLimits/updated", params: { rateLimits: row.update } }]);
    expect(client.lastLimit()?.reached).toBe(true);
    stub.send([
      {
        method: "account/rateLimits/updated",
        params: { rateLimits: { primary: { usedPercent: 100 } } },
      },
    ]);
    expect(client.lastLimit()?.reached).toBe(true);
    // The next complete reading says the same: nothing is sent.
    limits.value = fullButAllowed(row.update);
    const events = await collect(client.run(call()));
    expect(events).toEqual([{ type: "end", reason: "error", code: "provider_rate_limited" }]);
    expect(stub.turns.filter((turn) => !turn.warmup)).toHaveLength(0);
  });
});

describe("a real usage refusal", () => {
  const RATE_LIMITED = [{ type: "end", reason: "error", code: "provider_rate_limited" }];
  const refusing = (value: unknown) => {
    const state = { refuse: true, hold: false };
    const clock = { now: 1_000_000 };
    const stub = appServer({
      limits: { value },
      screen: (at) => {
        if (state.hold) return null;
        return state.refuse
          ? [
              turnDone(at.thread, at.turn, "failed", {
                message: "limit",
                codexErrorInfo: "usageLimitExceeded",
              }),
            ]
          : answer("click 1 2\n")(at);
      },
    });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan", () => clock.now);
    const step = () => collect(client.run(call()));
    return { state, clock, stub, client, step };
  };

  it("lets one real request ask again after the short hold, and its answer counts", async () => {
    // At 100% and still allowed, no reset time known: only the refusal holds.
    const { state, clock, stub, client, step } = refusing(fullButAllowed());
    expect((await step()).at(-1)).toEqual(RATE_LIMITED[0]);
    expect(stub.turns).toHaveLength(1);
    clock.now += REFUSAL_RETRY_MS - 1;
    expect(await step()).toEqual(RATE_LIMITED);
    expect(stub.turns).toHaveLength(1);
    // Refused again: the hold starts again.
    clock.now += 1;
    expect((await step()).at(-1)).toEqual(RATE_LIMITED[0]);
    expect(stub.turns).toHaveLength(2);
    expect(await step()).toEqual(RATE_LIMITED);
    expect(stub.turns).toHaveLength(2);
    // One asks at a time; the others wait for its answer.
    clock.now += REFUSAL_RETRY_MS;
    state.refuse = false;
    state.hold = true;
    const asked = stub.next("turn/start");
    const asking = step();
    await asked;
    expect(await step()).toEqual(RATE_LIMITED);
    expect(client.lastLimit()?.reached).toBe(true);
    expect(stub.turns).toHaveLength(3);
    state.hold = false;
    stub.send(answer("click 1 2\n")(stub.turns[2]!)!);
    expect((await asking).at(-1)).toEqual({ type: "end", reason: "stop" });
    // Answered: the plan has room, and the next step goes out at once.
    expect(client.lastLimit()?.reached).toBe(false);
    expect((await step()).at(-1)).toEqual({ type: "end", reason: "stop" });
    expect(stub.turns).toHaveLength(4);
  });

  it("asks again before a known reset once the reading shows room", async () => {
    const reset = 1_800_000_000;
    const { state, clock, stub, step } = refusing(
      fullButAllowed({ primary: { usedPercent: 99, resetsAt: reset } }),
    );
    clock.now = (reset - 3_600) * 1000;
    await step();
    state.refuse = false;
    clock.now += REFUSAL_RETRY_MS;
    expect((await step()).at(-1)).toEqual({ type: "end", reason: "stop" });
    expect(stub.turns).toHaveLength(2);
  });

  it("gives the retry back when a cancel ends it before an answer", async () => {
    const { state, clock, stub, client, step } = refusing(fullButAllowed());
    await step();
    clock.now += REFUSAL_RETRY_MS;
    Object.assign(state, { refuse: false, hold: true });
    const cancel = new AbortController();
    const asked = stub.next("turn/start");
    const asking = collect(client.run(call({ signal: cancel.signal })));
    await asked;
    cancel.abort();
    await asking;
    state.hold = false;
    expect((await step()).at(-1)).toEqual({ type: "end", reason: "stop" });
  });

  it.each([
    { name: "credits are left", credits: { hasCredits: true, unlimited: false, balance: "5" } },
    { name: "credits are unlimited", credits: { hasCredits: false, unlimited: true } },
    { name: "credits are not named", credits: null },
  ])("never asks again early when $name", async ({ credits }) => {
    const { state, clock, stub, step } = refusing(
      fullButAllowed({ primary: { usedPercent: 99 }, credits }),
    );
    await step();
    state.refuse = false;
    clock.now += 2 * REFUSAL_RETRY_MS;
    expect(await step()).toEqual(RATE_LIMITED);
    expect(stub.turns).toHaveLength(1);
  });
});

describe("a plan limit that cannot be read", () => {
  it("refuses the warm-up and the step on a new process, so a spent plan never runs on credits", async () => {
    const stub = appServer({ limits: { value: READ_FAILS } });
    const client = await opened(stub);
    expect(client.lastLimit()).toBeNull();
    expect(client.warmReady("hands-session-1")).toBe(false);
    const events = await collect(client.run(call(), { session: "hands-session-1", lines: LINES }));
    expect(events.at(-1)).toMatchObject({ type: "end", reason: "error" });
    expect(stub.methods("thread/start")).toHaveLength(0);
    expect(stub.turns).toHaveLength(0);
    // A reading the client does not understand is no reading either.
    const odd = appServer({ limits: { value: { quota: "fine" } } });
    const oddClient = await opened(odd);
    await collect(oddClient.run(call(), { session: "hands-session-1", lines: LINES }));
    expect(odd.turns).toHaveLength(0);
  });

  it("a recheck during a failed read keeps a reached limit and never says ready", async () => {
    const limits = { value: { rateLimits: { primary: { usedPercent: 100 } } } as unknown };
    const stub = appServer({ limits });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    expect((await client.check(MODEL, false, new AbortController().signal)).state).toBe(
      "limit_reached",
    );
    limits.value = READ_FAILS;
    const recheck = await client.check(MODEL, false, new AbortController().signal);
    expect(recheck.state).toBe("limit_reached");
    expect(client.lastLimit()?.reached).toBe(true);
    // Recheck starts a new process; the reached limit survives it while the read fails.
    const fresh0 = await client.check(MODEL, true, new AbortController().signal);
    expect(fresh0.state).toBe("limit_reached");
    expect(stub.processes()).toBe(2);
    expect(client.lastLimit()?.reached).toBe(true);
    const events = await collect(client.run(call()));
    expect(events.at(-1)).toMatchObject({ type: "end", reason: "error" });
    expect(stub.turns).toHaveLength(0);
    // With no limit known, a failed read is a failed check, not a ready plan.
    const fresh = new CodexPlanClient(
      appServer({ limits: { value: READ_FAILS } }).open,
      "/Users/example/plan",
    );
    expect((await fresh.check(MODEL, false, new AbortController().signal)).state).toBe(
      "check_failed",
    );
  });
});

describe("streamed lines", () => {
  it("releases complete say and ink lines while the answer streams, and holds input", async () => {
    let send: (messages: readonly unknown[]) => void = () => undefined;
    const pending: StartedTurn[] = [];
    const stub = appServer({ screen: (turn) => (pending.push(turn), null) });
    send = stub.send;
    const client = await opened(stub);
    const run = client.run(call(), { session: "hands-session-1", lines: LINES });
    expect((await run.next()).value).toEqual({ type: "headers" });
    const { thread, turn } = pending[0]!;
    send([
      started(thread, turn, "a1", "final_answer"),
      delta_(thread, turn, "a1", 'say "Opening it"\nclick 10 20\nty'),
    ]);
    // Speech leaves before the item completes; the click and everything after it wait.
    expect((await run.next()).value).toEqual({ type: "text", text: 'say "Opening it"\n' });
    send([
      delta_(thread, turn, "a1", 'pe "hello"\n'),
      completedItem(thread, turn, "a1", "final_answer"),
      turnDone(thread, turn),
    ]);
    const rest = await collect({ [Symbol.asyncIterator]: () => run });
    expect(rest).toEqual([
      { type: "text", text: 'click 10 20\ntype "hello"\n' },
      { type: "end", reason: "stop" },
    ]);
  });

  it("a command or done never leaves before the completion, so commentary cannot have run it", async () => {
    for (const first of ["click 10 20\n", "press cmd+t\n", "done\n"]) {
      const stub = appServer({
        screen: ({ thread, turn }) => [
          started(thread, turn, "a1", "final_answer"),
          delta_(thread, turn, "a1", first),
          completedItem(thread, turn, "a1", "commentary"),
          turnDone(thread, turn),
        ],
      });
      const client = await opened(stub);
      const events = await collect(
        client.run(call(), { session: "hands-session-1", lines: LINES }),
      );
      // The item started as an answer and completed as commentary: the desktop got nothing.
      expect(texts(events)).toEqual([]);
      expect(events.at(-1)).toEqual({
        type: "end",
        reason: "refused",
        code: "provider_bad_output",
      });
    }
  });

  it("a line that does not parse holds the rest until the completion", async () => {
    const stub = appServer({
      screen: answer("I will open it.\n", "click 10 20\n"),
    });
    const client = await opened(stub);
    const events = await collect(client.run(call(), { session: "hands-session-1", lines: LINES }));
    expect(texts(events)).toEqual(["I will open it.\n", "click 10 20\n"]);
  });

  it("a tool attempt after a released line stops everything after it", async () => {
    const stub = appServer({
      screen: ({ thread, turn }) => [
        started(thread, turn, "a1", "final_answer"),
        delta_(thread, turn, "a1", 'say "Opening it"\n'),
        {
          method: "item/started",
          params: { threadId: thread, turnId: turn, item: { type: "commandExecution", id: "x" } },
        },
        delta_(thread, turn, "a1", "click 30 40\n"),
        completedItem(thread, turn, "a1", "final_answer"),
        turnDone(thread, turn),
      ],
    });
    const client = await opened(stub);
    const events = await collect(client.run(call(), { session: "hands-session-1", lines: LINES }));
    // Only speech left early; the click after the tool attempt never did.
    expect(events).toEqual([
      { type: "headers" },
      { type: "text", text: 'say "Opening it"\n' },
      { type: "end", reason: "refused", code: "provider_bad_output" },
    ]);
  });

  it("released lines whose item completes as commentary refuse the turn", async () => {
    const stub = appServer({
      screen: ({ thread, turn }) => [
        started(thread, turn, "a1", "final_answer"),
        delta_(thread, turn, "a1", 'say "Opening it"\n'),
        completedItem(thread, turn, "a1", null),
        turnDone(thread, turn),
      ],
    });
    const client = await opened(stub);
    const events = await collect(client.run(call(), { session: "hands-session-1", lines: LINES }));
    expect(events.at(-1)).toEqual({ type: "end", reason: "refused", code: "provider_bad_output" });
  });

  it("an item that did not start as an answer, or a call without a frame, streams nothing early", async () => {
    const pending: StartedTurn[] = [];
    const stub = appServer({ screen: (turn) => (pending.push(turn), null) });
    const client = await opened(stub);
    const run = client.run(call(), { session: "hands-session-1" });
    await run.next();
    const { thread, turn } = pending[0]!;
    stub.send([
      started(thread, turn, "a1", "final_answer"),
      delta_(thread, turn, "a1", "click 10 20\n"),
      completedItem(thread, turn, "a1", "final_answer"),
      turnDone(thread, turn),
    ]);
    expect(texts(await collect({ [Symbol.asyncIterator]: () => run }))).toEqual(["click 10 20\n"]);
    const unphased = appServer({
      screen: ({ thread: t, turn: u }) => [
        started(t, u, "a1", null),
        delta_(t, u, "a1", "click 10 20\n"),
        completedItem(t, u, "a1", "final_answer"),
        turnDone(t, u),
      ],
    });
    const other = await opened(unphased);
    const events = await collect(other.run(call(), { session: "hands-session-1", lines: LINES }));
    expect(texts(events)).toEqual(["click 10 20\n"]);
  });
});

describe("tiers and models", () => {
  it("Faster asks for the priority tier on models that offer it, and says Standard otherwise", async () => {
    const stub = appServer();
    const client = await opened(stub);
    await collect(client.run(call(), { session: "hands-session-1", tier: "faster" }));
    expect(stub.turns.find((turn) => !turn.warmup)!.params.serviceTierForTurn).toBe("priority");
    expect(client.turnFacts(MODEL, "faster")).toEqual({
      model: MODEL,
      effort: "low",
      tier: "faster",
    });
    // Warm-ups stay on the standard tier whatever is chosen.
    expect(
      stub.turns.filter((turn) => turn.warmup).map((turn) => turn.params.serviceTierForTurn),
    ).toEqual(["default", "priority"]);
    await collect(client.run({ ...call(), model: "gpt-6.3-astra" }, { tier: "faster" }));
    expect(stub.turns.at(-1)!.params).toMatchObject({
      model: "gpt-6.3-astra",
      serviceTierForTurn: "default",
    });
    expect(client.turnFacts("gpt-6.3-astra", "faster")).toEqual({
      model: "gpt-6.3-astra",
      effort: "low",
      tier: "standard",
    });
  });

  it("Ultrafast asks for ultrafast where listed, steps down to priority, then default", async () => {
    const sol = {
      model: "gpt-6.2-sol",
      displayName: "GPT-6.2 Sol",
      inputModalities: ["text", "image"],
      supportedReasoningEfforts: [{ reasoningEffort: "low" }],
      serviceTiers: [
        { id: "priority", name: "Fast" },
        { id: "ultrafast", name: "Ultrafast" },
      ],
    };
    const stub = appServer({ models: [...MODELS, sol] });
    const client = await opened(stub);
    await collect(client.run({ ...call(), model: "gpt-6.2-sol" }, { tier: "ultrafast" }));
    expect(stub.turns.at(-1)!.params).toMatchObject({
      model: "gpt-6.2-sol",
      serviceTierForTurn: "ultrafast",
    });
    expect(client.turnFacts("gpt-6.2-sol", "ultrafast")?.tier).toBe("ultrafast");
    // Terra lists only priority: Ultrafast runs at Faster and the header says so.
    await collect(client.run(call(), { session: "hands-session-1", tier: "ultrafast" }));
    expect(
      stub.turns.find((turn) => !turn.warmup && turn.params.model === MODEL)!.params,
    ).toMatchObject({ serviceTierForTurn: "priority" });
    expect(client.turnFacts(MODEL, "ultrafast")?.tier).toBe("faster");
    // Astra lists no faster tier: Ultrafast runs at Standard.
    await collect(client.run({ ...call(), model: "gpt-6.3-astra" }, { tier: "ultrafast" }));
    expect(stub.turns.at(-1)!.params).toMatchObject({
      model: "gpt-6.3-astra",
      serviceTierForTurn: "default",
    });
    expect(client.turnFacts("gpt-6.3-astra", "ultrafast")?.tier).toBe("standard");
    // Warm-ups stay on the standard tier.
    expect(
      new Set(
        stub.turns.filter((turn) => turn.warmup).map((turn) => turn.params.serviceTierForTurn),
      ),
    ).toEqual(new Set(["default", "priority"]));
    // Faster never reaches for ultrafast, even where it is listed.
    expect(resolvePlanTier("faster", { priority: true, ultrafast: true })).toEqual({
      wire: "priority",
      ran: "faster",
    });
    expect(resolvePlanTier(undefined, { priority: true, ultrafast: true })).toEqual({
      wire: "default",
      ran: "standard",
    });
  });

  it("lists only the image models the plan offers, without models that failed testing", async () => {
    const stub = appServer();
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    const checked = await client.check(MODEL, false, new AbortController().signal);
    expect(checked.state).toBe("ready");
    const listed = planModelsOf(checked.models);
    expect(listed).toEqual([
      {
        id: MODEL,
        label: "GPT-6.1 Terra",
        result: "tested",
        note: "Right on every test screen, but OpenAI allows it few steps a minute.",
        faster: true,
        ultrafast: false,
      },
      {
        id: "gpt-6.3-astra",
        label: "GPT-6.3-Astra",
        result: "tested",
        note: "Right on every test screen, but slower.",
        faster: false,
        ultrafast: false,
      },
    ]);
    // Luna planned wrongly in testing: it is never used, even when named.
    const luna = await collect(client.run({ ...call(), model: "gpt-6-luna" }));
    expect(luna.at(-1)).toEqual({ type: "end", reason: "error", code: "not_configured" });
  });

  it("a chosen model that disappears is reported, and its turn sends no screen", async () => {
    const models = [...MODELS];
    const stub = appServer({ models });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    expect((await client.check(MODEL, false, new AbortController().signal)).state).toBe("ready");
    models.splice(0, 1);
    const gone = await client.check(MODEL, false, new AbortController().signal);
    expect(gone.state).toBe("no_model");
    expect(gone.models.map((model) => model.id)).toEqual(["gpt-6.3-astra"]);
    expect(client.modelMissing(MODEL)).toBe(true);
    const turns = stub.turns.length;
    const events = await collect(client.run(call()));
    expect(events.at(-1)).toEqual({ type: "end", reason: "error", code: "not_configured" });
    expect(stub.turns.length).toBe(turns);
    // A session on it warms nothing.
    await client.openSession("hands-session-1", MODEL, SYSTEM);
    expect(client.prepare("hands-session-1")).toBe("warming");
    await client.warmSettled("hands-session-1");
    expect(client.warmReady("hands-session-1")).toBe(false);
    expect(stub.turns.length).toBe(turns);
  });

  it("a recheck while a warm thread waits still sees a sign-out or an API key", async () => {
    for (const [reply, state] of [
      [{ account: { type: "apiKey" } }, "api_key"],
      [{ account: null }, "signed_out"],
    ] as const) {
      const account = { value: undefined as unknown };
      const stub = appServer({ account });
      const client = await opened(stub);
      expect(client.warmReady("hands-session-1")).toBe(true);
      account.value = reply;
      const checked = await client.check(MODEL, true, new AbortController().signal);
      expect(checked.state).toBe(state);
      // The warm thread and the process it lived in are gone; no turn goes to the old process.
      expect(client.warmReady("hands-session-1")).toBe(false);
      expect(stub.unsubscribed()).toContain("th-1");
      const events = await collect(client.run(call(), { session: "hands-session-1" }));
      expect(events.at(-1)).toMatchObject({ type: "end", reason: "error", code: "provider_auth" });
      expect(stub.turns.filter((turn) => !turn.warmup)).toHaveLength(0);
    }
  });

  it("a recheck keeps the process while a warm thread waits", async () => {
    const stub = appServer();
    const client = await opened(stub);
    await client.check(MODEL, true, new AbortController().signal);
    expect(stub.processes()).toBe(1);
    expect(client.warmReady("hands-session-1")).toBe(true);
  });
});

describe("session lifetime", () => {
  it("an open that runs after the session ended warms nothing", async () => {
    const stub = appServer();
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    client.closeSession("hands-session-1");
    await client.openSession("hands-session-1", MODEL, SYSTEM);
    expect(client.prepare("hands-session-1")).toBe("off");
    expect(stub.turns).toHaveLength(0);
  });

  it("an idle session drops its threads but warms again on the next speech start", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stub = appServer();
      const client = await opened(stub);
      vi.advanceTimersByTime(LANE_IDLE_MS + 1);
      expect(client.warmReady("hands-session-1")).toBe(false);
      expect(stub.unsubscribed()).toEqual(["th-1"]);
      expect(client.prepare("hands-session-1")).toBe("warming");
      await client.warmSettled("hands-session-1");
      expect(client.warmReady("hands-session-1")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("turn facts never start a process of their own", async () => {
    const stub = appServer();
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    const facts = await client.prepareModel(MODEL, "faster", new AbortController().signal);
    expect(facts).toBeNull();
    expect(stub.processes()).toBe(0);
  });
});

describe("a cancel before the screen goes", () => {
  it("gives the warm thread back unused, and one that got the screen is never reused", async () => {
    const stub = appServer({
      screen: (turn) => (turn.thread === "th-1" ? null : answer("click 1 2\n")(turn)),
    });
    const client = await opened(stub);
    const early = new AbortController();
    early.abort();
    await collect(client.run(call({ signal: early.signal }), { session: "hands-session-1" }));
    // Nothing reached the thread: it still waits, and no screen turn was sent.
    expect(client.warmReady("hands-session-1")).toBe(true);
    expect(stub.turns.filter((turn) => !turn.warmup)).toHaveLength(0);
    expect(stub.unsubscribed()).toEqual([]);
    const late = new AbortController();
    const run = client.run(call({ signal: late.signal }), { session: "hands-session-1" });
    await run.next();
    late.abort();
    await run.next();
    const screen = stub.turns.find((turn) => !turn.warmup)!;
    expect(screen.thread).toBe("th-1");
    expect(stub.unsubscribed()).toContain("th-1");
    await client.warmSettled("hands-session-1");
    // The next request gets the spare, never the thread that saw the screen.
    await collect(client.run(call(), { session: "hands-session-1" }));
    const screens = stub.turns.filter((turn) => !turn.warmup).map((turn) => turn.thread);
    expect(screens).toHaveLength(2);
    expect(screens[1]).not.toBe("th-1");
  });
});

describe("the Codex binary the plan route runs (t101)", () => {
  it("installs from Settings a version the plan route accepts", () => {
    for (const [platform, arch] of [
      ["darwin", "arm64"],
      ["darwin", "x64"],
    ] as const) {
      const asset = resolveCodexReleaseAsset(platform, arch);
      expect(asset, `${platform}-${arch}`).not.toBeNull();
      expect(testedCodexRelease(asset!.version), asset!.version).toBe(true);
    }
  });

  it("runs Persi's own copy when the codex on PATH is an untested version", () => {
    const brew = { executablePath: "/opt/brew/codex", source: "local", version: "0.181.0" };
    const managed = { executablePath: "/persi/codex", version: "0.177.3" };
    expect(planCodexBinary(brew, managed)).toBe("/persi/codex");
    expect(planCodexBinary(brew, null)).toBe("/opt/brew/codex");
    expect(planCodexBinary(brew, { ...managed, version: "0.172.0" })).toBe("/opt/brew/codex");
    // 0.179.0 passed the rerun tool-call and disk checks: used where it is.
    expect(planCodexBinary({ ...brew, version: "0.179.0" }, managed)).toBe("/opt/brew/codex");
    // Exact releases only: a patch nobody measured is not tested by its line.
    expect(planCodexBinary({ ...brew, version: "0.177.1" }, managed)).toBe("/persi/codex");
  });

  it("picks the copy ChatGPT voice was tested on by its own list", () => {
    const brew = { executablePath: "/opt/brew/codex", source: "local", version: "0.178.0" };
    const managed = { executablePath: "/persi/codex", version: "0.177.3" };
    // 0.178.0 plans, so the planner keeps it, but voice was never tested on it.
    expect(planCodexBinary(brew, managed)).toBe("/opt/brew/codex");
    expect(planCodexBinary(brew, managed, voiceCodexTested)).toBe("/persi/codex");
    expect(planCodexBinary({ ...brew, version: "0.177.3" }, null, voiceCodexTested)).toBe(
      "/opt/brew/codex",
    );
    expect(planCodexBinary(brew, { ...managed, version: "0.177.4" }, voiceCodexTested)).toBe(
      "/opt/brew/codex",
    );
  });
});

describe("the Codex version in the initialize user agent", () => {
  it("reads a release or pre-release, and nothing the plan status could not carry", () => {
    expect(codexVersion(USER_AGENT)).toBe("0.177.3");
    expect(codexVersion("codex_cli_rs/0.180.0-alpha.2 (Mac OS 27.2.1; arm64)")).toBe(
      "0.180.0-alpha.2",
    );
    // The plan status carries a version of at most 100 characters.
    // A bare separator is no pre-release.
    expect(codexVersion("a/0.180.0-")).toBeNull();
    expect(codexVersion("a/0.180.0. (Mac OS)")).toBeNull();
    expect(codexVersion(`a/0.180.0-${"x".repeat(150)}`)).toBeNull();
    expect(codexVersion(`a/0.180.0-${"x".repeat(150)} (Mac OS)`)).toBeNull();
    expect(codexVersion(`a/${"1".repeat(150)}.0.0`)).toBeNull();
    expect(codexVersion(`a/0.177.3 ${"x".repeat(5_000)}`)).toBeNull();
    expect(testedCodexVersion(`a/0.177.3 ${"x".repeat(5_000)}`)).toBe(false);
  });

  it("refuses a long agent unread, and a long run of digits as a version", () => {
    const hostile = `a/1.2.${"3".repeat(50_000)}!`;
    expect(codexVersion(hostile)).toBeNull();
    expect(codexVersion(hostile.slice(0, 1_000))).toBeNull();
  });
});

it("turns each named MCP server off by a bare per-server flag, and nothing it cannot name", () => {
  const base = codexArgs();
  expect(base).toContain("mcp_servers={}");
  expect(base.some((arg) => /^mcp_servers\.[^=]+\.enabled=false$/.test(arg))).toBe(false);
  const off = codexArgs(["higgsfield", "node_repl", "a.b", 'x"y', "c=d"]);
  // On 0.177.3 a quoted key (`mcp_servers."x".enabled`) stopped the process, and `mcp_servers={}`
  // stopped no listed server; only the bare per-server key read back as off.
  expect(off.slice(base.length)).toEqual([
    "-c",
    "mcp_servers.higgsfield.enabled=false",
    "-c",
    "mcp_servers.node_repl.enabled=false",
  ]);
  expect(off.slice(0, base.length)).toEqual(base);
  // Only names are read from config/read, sorted; a name no flag can carry fails the read.
  expect(
    mcpServerNames({ mcp_servers: { node_repl: { env: { TOKEN: "x" } }, higgsfield: {} } }),
  ).toEqual(["higgsfield", "node_repl"]);
  expect(mcpServerNames({ mcp_servers: {} })).toEqual([]);
  expect(mcpServerNames({ mcp_servers: { "a.b": {} } })).toBeNull();
  expect(mcpServerNames({ mcp_servers: null })).toBeNull();
  expect(mcpServerNames({})).toBeNull();
});

describe("a running Codex that still serves", () => {
  it("passes for a minute without another account or limit read, and never a changed route", async () => {
    const stub = appServer();
    const clock = { now: 1_000_000 };
    const config = { value: STRICT_CONFIG as object };
    const open: CodexOpen = (handlers) => {
      const inner = stub.open(handlers);
      return {
        ...inner,
        write: (text) => {
          const rpc = JSON.parse(text) as Rpc;
          if (rpc.method !== "config/read") return inner.write(text);
          handlers.line(JSON.stringify({ id: rpc.id, result: { config: config.value } }));
        },
      };
    };
    const client = new CodexPlanClient(open, "/Users/example/plan", () => clock.now);
    const serves = () => client.stillServes(new AbortController().signal);
    expect(await serves()).toBe(false);
    await collect(client.run(call()));
    const reads = () =>
      stub.methods("account/read").length + stub.methods("account/rateLimits/read").length;
    const before = reads();
    expect(client.servedLately).toBe(false);
    expect(await serves()).toBe(true);
    expect(reads()).toBe(before + 2);
    clock.now += STILL_SERVED_MS - 1;
    expect(await serves()).toBe(true);
    expect(reads()).toBe(before + 2);
    // The pass is not renewed by being used.
    clock.now += 1;
    expect(client.servedLately).toBe(false);
    expect(await serves()).toBe(true);
    expect(reads()).toBe(before + 4);
    config.value = { ...STRICT_CONFIG, model_provider: "proxy" };
    expect(await serves()).toBe(false);
    expect(client.servedLately).toBe(false);
    config.value = STRICT_CONFIG;
    expect(await serves()).toBe(true);
    client.forgetServed();
    expect(client.servedLately).toBe(false);
    expect(await serves()).toBe(true);
    stub.crash();
    expect(client.servedLately).toBe(false);
    expect(await serves()).toBe(false);
  });
});

describe("open turns", () => {
  const SESSION = "hands-session-1";
  const OPEN_SYSTEM = "fixed open text";
  const open = (request: string, more: Partial<CodexRunOptions> = {}): CodexRunOptions => ({
    session: SESSION,
    lines: LINES,
    open: { request, system: OPEN_SYSTEM, lookContext: `later screen of ${request}` },
    ...more,
  });
  const lookCall = (at: StartedTurn, id: string, over: Record<string, unknown> = {}) => ({
    id,
    method: "item/tool/call",
    params: {
      threadId: at.thread,
      turnId: at.turn,
      callId: id,
      namespace: null,
      tool: "look",
      arguments: {},
      ...over,
    },
  });
  /** One whole message, commentary unless named, with its deltas. */
  const message = (
    at: StartedTurn,
    id: string,
    deltas: readonly string[],
    phase = "commentary",
  ) => [
    started(at.thread, at.turn, id, phase),
    ...deltas.map((delta) => delta_(at.thread, at.turn, id, delta)),
    completedItem(at.thread, at.turn, id, phase),
  ];
  const tokens = (at: StartedTurn, inputTokens: number, cachedInputTokens: number) => ({
    method: "thread/tokenUsage/updated",
    params: {
      threadId: at.thread,
      turnId: at.turn,
      tokenUsage: { last: { inputTokens, cachedInputTokens, outputTokens: 10 } },
    },
  });
  const replies = (stub: ReturnType<typeof appServer>, id: string) =>
    stub.seen.filter((rpc) => (rpc as { id?: unknown }).id === id && rpc.method === undefined) as {
      result?: { success: boolean; contentItems: { type: string }[] };
      error?: unknown;
    }[];
  /** The first screen of `request`, up to its waiting `look`. */
  async function looking(request = "req-1", first: readonly string[] = ["press #1\n"]) {
    const stub = appServer({
      isolates: true,
      screen: (at) => [...message(at, "m1", first), lookCall(at, "call-1")],
    });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    const events = await collect(client.run(call({ jpeg: "SCREEN1" }), open(request)));
    return { stub, client, events, at: stub.turns[0]! };
  }

  it("runs a whole request in one model turn, answering each look with the next screen", async () => {
    const { stub, client, events, at } = await looking("req-1", ["press", " #1\ntype #2 ", '"hi"']);
    // Commentary lines leave whole, and the last one once its message completed.
    expect(texts(events)).toEqual(["press #1\n", 'type #2 "hi"\n']);
    expect(events.at(-1)).toEqual({ type: "end", reason: "stop" });
    expect(client.lookWaits(SESSION)).toBe(true);
    const params = stub.methods("thread/start")[0]!.params!;
    expect(params).toMatchObject({
      isolatedDynamicTools: true,
      environments: [],
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "untrusted",
      baseInstructions: OPEN_SYSTEM,
      dynamicTools: [LOOK_TOOL],
      config: { thread_unload_delay_secs: 0, model_reasoning_effort: "low" },
    });
    expect(params.developerInstructions).toEqual(expect.any(String));

    // Lines stream before the message completes, on the frame of the new screen.
    const second = client.run(
      call({ context: "whole context", jpeg: "SCREEN2" }),
      open("req-1", { lines: { ...LINES, elements: [9] } }),
    );
    expect((await second.next()).value).toEqual({ type: "headers" });
    expect(replies(stub, "call-1")).toEqual([
      {
        jsonrpc: "2.0",
        id: "call-1",
        result: {
          success: true,
          contentItems: [
            { type: "inputText", text: "later screen of req-1" },
            { type: "inputImage", imageUrl: "data:image/jpeg;base64,SCREEN2" },
          ],
        },
      },
    ]);
    stub.send([
      started(at.thread, at.turn, "m2", "commentary"),
      delta_(at.thread, at.turn, "m2", "press #9\npre"),
    ]);
    expect((await second.next()).value).toEqual({ type: "text", text: "press #9\n" });
    stub.send([
      delta_(at.thread, at.turn, "m2", "ss return"),
      completedItem(at.thread, at.turn, "m2", "commentary"),
      tokens(at, 3000, 2500),
      lookCall(at, "call-2"),
    ]);
    expect(await collect(second)).toEqual([
      { type: "text", text: "press return\n" },
      { type: "usage", inputTokens: 3000, outputTokens: 10, cachedInputTokens: 2500 },
      { type: "end", reason: "stop" },
    ]);

    // The model finishes: the reply ends and the thread goes, with every screen in it.
    const third = client.run(call({ jpeg: "SCREEN3" }), open("req-1"));
    await third.next();
    stub.send([
      ...message(at, "m3", ['done "Sent."\n', "press #1"], "final_answer"),
      turnDone(at.thread, at.turn),
    ]);
    // Nothing leaves after `done`.
    expect(texts(await collect(third))).toEqual(['done "Sent."\n']);
    expect(stub.unsubscribed()).toEqual([at.thread]);
    expect(stub.methods("turn/start")).toHaveLength(1);
    expect(stub.methods("turn/interrupt")).toHaveLength(0);
    expect(client.stats).toMatchObject({ openTurns: 1, openLooks: 2 });
  });

  const reconnecting = (at: StartedTurn, willRetry: boolean, status = 429) => ({
    method: "error",
    params: {
      threadId: at.thread,
      turnId: at.turn,
      willRetry,
      error: {
        message: "Reconnecting... 1/5",
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: status } },
      },
    },
  });

  it("waits while Codex reconnects by itself, and never repeats lines that left", async () => {
    const answer = async (screen: (at: StartedTurn) => object[]) => {
      const stub = appServer({ isolates: true, screen });
      const client = new CodexPlanClient(stub.open, "/Users/example/plan");
      return collect(client.run(call({ jpeg: "SCREEN1" }), open("req-1")));
    };
    const whole = await answer((at) => [
      started(at.thread, at.turn, "cut", "commentary"),
      delta_(at.thread, at.turn, "cut", "press"),
      reconnecting(at, true, 502),
      ...message(at, "m1", ["press #1\n"]),
      lookCall(at, "call-1"),
    ]);
    expect(texts(whole)).toEqual(["press #1\n"]);
    expect(whole.at(-1)).toEqual({ type: "end", reason: "stop" });
    // A look announced before the cut is asked again: that is one look, not two.
    const looking = (at: StartedTurn, id: string) => ({
      method: "item/started",
      params: {
        threadId: at.thread,
        turnId: at.turn,
        item: { type: "dynamicToolCall", id, tool: "look" },
      },
    });
    const again = await answer((at) => [
      looking(at, "t1"),
      reconnecting(at, true, 502),
      looking(at, "t2"),
      lookCall(at, "call-1"),
    ]);
    expect(again.at(-1)).toEqual({ type: "end", reason: "stop" });
    const limited = { type: "end", reason: "error", code: "provider_rate_limited" };
    // A line that left may have run: the new answer would write it again.
    const late = await answer((at) => [
      ...message(at, "m1", ["press #1\n"]),
      reconnecting(at, true),
      ...message(at, "m2", ["press #1\n"]),
    ]);
    expect(texts(late)).toEqual(["press #1\n"]);
    expect(late.at(-1)).toEqual(limited);
    expect((await answer((at) => [reconnecting(at, false)])).at(-1)).toEqual(limited);
  });

  it("another model of the plan answers at once while OpenAI holds the chosen one back", async () => {
    const asked: string[] = [];
    let nowMs = 1_000_000;
    let limited = new Set([MODEL]);
    const stub = appServer({
      isolates: true,
      screen: (at) => {
        const start = stub.methods("turn/start").at(-1)!.params as { model: string };
        asked.push(start.model);
        return limited.has(start.model)
          ? [reconnecting(at, true)]
          : [
              ...message(at, `m${asked.length}`, ["done\n"], "final_answer"),
              turnDone(at.thread, at.turn),
            ];
      },
    });
    const allowed = (model: string) => model === "gpt-6.3-astra";
    const client = new CodexPlanClient(stub.open, "/Users/example/plan", () => nowMs, allowed);
    const ran: string[] = [];
    const onThread: CodexRunOptions["onThread"] = (_warm, _open, model) => ran.push(model);
    const ask = (id: string) =>
      collect(client.run(call({ jpeg: "SCREEN" }), open(id, { onThread })));
    const first = await ask("req-1");
    expect(texts(first)).toEqual(["done\n"]);
    expect(first.at(-1)).toEqual({ type: "end", reason: "stop" });
    expect(first.filter((event) => event.type === "headers")).toHaveLength(1);
    expect(asked).toEqual([MODEL, "gpt-6.3-astra"]);
    // The last model named is the one that answered.
    expect(ran).toEqual([MODEL, "gpt-6.3-astra"]);
    // The held model is not asked again for a minute, then it is.
    await ask("req-2");
    expect(asked.slice(2)).toEqual(["gpt-6.3-astra"]);
    limited = new Set();
    nowMs += 60_001;
    await ask("req-3");
    expect(asked.slice(3)).toEqual([MODEL]);
    expect(client.stats.standIns).toBe(2);
  });

  it("no model the rules refuse stands in: Codex waits and asks again by itself", async () => {
    const rules = { allowed: false };
    const held: StartedTurn[] = [];
    const holding: Script = (at) => {
      held.push(at);
      return at.params.model === MODEL ? [reconnecting(at, true)] : null;
    };
    const stub = appServer({ warmup: holding, screen: holding });
    const client = new CodexPlanClient(
      stub.open,
      "/Users/example/plan",
      () => 1_000_000,
      () => rules.allowed,
    );
    await client.openSession(SESSION, MODEL, SYSTEM);
    const sent = stub.next("turn/start");
    const events = collect(client.run(call(), { session: SESSION, lines: LINES }));
    await sent;
    // The warm-up and the step both wait on the chosen model, as Codex asks again for each.
    expect(held.map((at) => [at.params.model, at.warmup])).toEqual([
      [MODEL, true],
      [MODEL, false],
    ]);
    expect(client.answering(MODEL)).toBe(MODEL);
    stub.send(answer("click 1 2\n")(held[1]!)!);
    expect(texts(await events)).toEqual(["click 1 2\n"]);
    // Refused for good: the plain limit, with no second model.
    const again = stub.next("turn/start");
    const refused = collect(client.run(call()));
    await again;
    stub.send([reconnecting(held.at(-1)!, false)]);
    expect((await refused).at(-1)).toMatchObject({ code: "provider_rate_limited" });
    expect(new Set(stub.turns.map((at) => at.params.model))).toEqual(new Set([MODEL]));
    expect(client.stats.standIns).toBe(0);
    // The rules are asked on every use: a change counts at once, both ways.
    rules.allowed = true;
    expect(client.answering(MODEL)).toBe("gpt-6.3-astra");
    rules.allowed = false;
    expect(client.answering(MODEL)).toBe(MODEL);
    client.close();
  });

  it("a request goes on in the open turn of its stand-in, while the rules allow it", async () => {
    let nowMs = 1_000_000;
    const rules = { allowed: true };
    let looks = 0;
    const stub = appServer({
      isolates: true,
      screen: (at) =>
        at.params.model === MODEL && looks === 0
          ? [reconnecting(at, true)]
          : [lookCall(at, `call-${(looks += 1)}`)],
    });
    const client = new CodexPlanClient(
      stub.open,
      "/Users/example/plan",
      () => nowMs,
      () => rules.allowed,
    );
    const next = () => client.run(call({ jpeg: "SCREEN" }), open("req-1"));
    await collect(next());
    // The chosen model is free again, but this request's turn waits on the other one.
    nowMs += 60_001;
    expect(client.answering(MODEL)).toBe(MODEL);
    const events = collect(next());
    await vi.waitFor(() => expect(replies(stub, "call-1")).toHaveLength(1));
    const at = stub.turns[1]!;
    stub.send([lookCall(at, "call-2")]);
    await events;
    expect(stub.turns.map((turn) => turn.params.model)).toEqual([MODEL, "gpt-6.3-astra"]);
    // Refused by a rules change: the next screen never reaches it.
    rules.allowed = false;
    await collect(next());
    expect(stub.turns.map((turn) => turn.params.model)).toEqual([MODEL, "gpt-6.3-astra", MODEL]);
    expect(stub.unsubscribed()).toContain(at.thread);
    expect(replies(stub, "call-2")[0]).toHaveProperty("error");
    client.close();
  });

  it("no second model is tried after a line left, or for a used-up plan", async () => {
    const run = async (screen: (at: StartedTurn) => object[]) => {
      const stub = appServer({ isolates: true, screen });
      const client = new CodexPlanClient(
        stub.open,
        "/Users/example/plan",
        () => 1_000_000,
        () => true,
      );
      const events = await collect(client.run(call({ jpeg: "SCREEN" }), open("req-1")));
      return { events, turns: stub.methods("turn/start").length };
    };
    const late = await run((at) => [...message(at, "m1", ["press #1\n"]), reconnecting(at, true)]);
    expect(texts(late.events)).toEqual(["press #1\n"]);
    expect(late.turns).toBe(1);
    const spent = await run((at) => [
      {
        method: "error",
        params: {
          threadId: at.thread,
          turnId: at.turn,
          willRetry: false,
          error: { message: "limit", codexErrorInfo: "usageLimitExceeded" },
        },
      },
    ]);
    expect(spent.events.at(-1)).toMatchObject({ code: "provider_rate_limited" });
    expect(spent.turns).toBe(1);
  });

  it("goes on in a new turn of the same thread when the model stopped without done", async () => {
    let count = 0;
    const stub = appServer({
      isolates: true,
      screen: (at) =>
        ++count === 1
          ? [...message(at, "m1", ["press #1\n"], "final_answer"), turnDone(at.thread, at.turn)]
          : [...message(at, "m1", ["done\n"], "final_answer"), turnDone(at.thread, at.turn)],
    });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    await collect(client.run(call(), open("req-1")));
    expect(stub.unsubscribed()).toEqual([]);
    const next = await collect(client.run(call(), open("req-1")));
    expect(texts(next)).toEqual(["done\n"]);
    expect(stub.methods("thread/start")).toHaveLength(1);
    expect(stub.turns.map((at) => at.thread)).toEqual(["th-1", "th-1"]);
    expect(stub.unsubscribed()).toEqual(["th-1"]);
  });

  it("a cancel closes the thread at once and never sends a cut line", async () => {
    const stub = appServer({
      isolates: true,
      screen: (at) => [
        started(at.thread, at.turn, "m1", "commentary"),
        delta_(at.thread, at.turn, "m1", "press #1\npress #2"),
      ],
    });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    const controller = new AbortController();
    const run = client.run(call({ signal: controller.signal }), open("req-1"));
    await run.next();
    expect((await run.next()).value).toEqual({ type: "text", text: "press #1\n" });
    controller.abort();
    expect(await collect(run)).toEqual([]);
    expect(stub.methods("turn/interrupt")).toHaveLength(1);
    expect(stub.unsubscribed()).toEqual(["th-1"]);
  });

  it.each<[string, (client: CodexPlanClient) => unknown]>([
    ["the session ends", (client) => client.closeSession(SESSION)],
    ["the client is replaced", (client) => client.close()],
    [
      "the next screen is cancelled before it is sent",
      async (client) => {
        const controller = new AbortController();
        const run = collect(client.run(call({ signal: controller.signal }), open("req-1")));
        controller.abort();
        await run;
      },
    ],
  ])("a waiting look is refused and its turn interrupted when %s", async (_, end) => {
    const { stub, client, at } = await looking();
    // The reply that ended does not hold the turn: only what comes next decides.
    expect(stub.unsubscribed()).toEqual([]);
    await end(client);
    const after = stub.seen.slice(stub.seen.findIndex((rpc) => rpc.method === "turn/interrupt"));
    expect(after[0]!.params).toEqual({ threadId: at.thread, turnId: at.turn });
    expect(after[1]).toMatchObject({ id: "call-1", error: { message: "refused" } });
    expect(stub.unsubscribed()).toEqual([at.thread]);
    expect(client.lookWaits(SESSION)).toBe(false);
  });

  it("a look outlives the reply's own cancel and deadline, and goes after no follow-up", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const stub = appServer({ isolates: true, screen: (at) => [lookCall(at, "call-1")] });
      const client = new CodexPlanClient(stub.open, "/Users/example/plan");
      await collect(client.run(call({ signal: controller.signal }), open("req-1")));
      // The server aborts every finished call.
      controller.abort();
      await vi.advanceTimersByTimeAsync(OPEN_FOLLOW_UP_MS - 1);
      expect(client.lookWaits(SESSION)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.lookWaits(SESSION)).toBe(false);
      expect(stub.unsubscribed()).toEqual(["th-1"]);
      // The next screen starts over with the whole context.
      await collect(client.run(call({ context: "whole context" }), open("req-1")));
      expect(stub.turns[1]).toMatchObject({ thread: "th-2" });
      expect(JSON.stringify(stub.turns[1]!.params.input)).toContain("whole context");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, Partial<CodexRunOptions>, string]>([
    ["another request", {}, "req-2"],
    ["another tier", { tier: "faster" }, "req-1"],
  ])(
    "%s closes the open thread and starts its own, with nothing of the first",
    async (_, more, id) => {
      const { stub, client, at } = await looking();
      await collect(client.run(call({ context: "NEW", jpeg: "SCREEN2" }), open(id, more)));
      expect(stub.unsubscribed()).toEqual([at.thread]);
      expect(replies(stub, "call-1")[0]!.error).toBeDefined();
      expect(stub.turns[1]!.thread).toBe("th-2");
      expect(JSON.stringify(stub.turns[1]!.params)).not.toMatch(/SCREEN1|later screen/);
      // A late line of the closed thread reaches nobody.
      stub.send(message(at, "m9", ["press #3\n"]));
      expect(client.lookWaits(SESSION)).toBe(true);
    },
  );

  it("a screen outside the request closes its open turn", async () => {
    const { stub, client, at } = await looking();
    await collect(client.run(call(), { session: SESSION, lines: LINES }));
    expect(stub.unsubscribed()).toContain(at.thread);
    expect(stub.turns[1]!.thread).toBe("th-2");
    expect(stub.methods("thread/start")[1]!.params).not.toHaveProperty("dynamicTools");
  });

  it.each<[string, (at: StartedTurn) => unknown[]]>([
    ["an unknown tool", (at) => [lookCall(at, "bad", { tool: "shell" })]],
    ["a look of another namespace", (at) => [lookCall(at, "bad", { namespace: "x" })]],
    [
      "an approval request",
      (at) => [
        { id: "bad", method: "item/fileChange/requestApproval", params: { threadId: at.thread } },
      ],
    ],
    [
      "any other item",
      (at) => [
        {
          method: "item/started",
          params: { threadId: at.thread, turnId: at.turn, item: { type: "commandExecution" } },
        },
      ],
    ],
    [
      "two calls announced at once",
      (at) =>
        ["c1", "c2"].map((id) => ({
          method: "item/started",
          params: {
            threadId: at.thread,
            turnId: at.turn,
            item: { type: "dynamicToolCall", id, tool: "look" },
          },
        })),
    ],
  ])("%s refuses the turn and closes the thread", async (_, sends) => {
    const stub = appServer({ isolates: true, screen: sends });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    const events = await collect(client.run(call(), open("req-1")));
    expect(events.at(-1)).toEqual({ type: "end", reason: "refused", code: "provider_bad_output" });
    expect(stub.methods("turn/interrupt")).toHaveLength(1);
    expect(stub.unsubscribed()).toEqual(["th-1"]);
    for (const reply of replies(stub, "bad")) expect(reply.error).toBeDefined();
  });

  it("a second call while one waits refuses both and closes the thread", async () => {
    const { stub, client, at } = await looking();
    stub.send([lookCall(at, "call-2")]);
    expect(client.lookWaits(SESSION)).toBe(false);
    for (const id of ["call-1", "call-2"]) expect(replies(stub, id)[0]!.error).toBeDefined();
    expect(stub.unsubscribed()).toEqual([at.thread]);
    // The request goes on, on a new thread.
    const next = await collect(client.run(call(), open("req-1")));
    expect(next.at(-1)).toEqual({ type: "end", reason: "stop" });
    expect(stub.turns[1]!.thread).toBe("th-2");
  });

  it("a process that exits while a look waits takes the thread, and the request starts over", async () => {
    const { stub, client } = await looking();
    stub.crash();
    expect(client.lookWaits(SESSION)).toBe(false);
    const next = await collect(client.run(call({ context: "whole context" }), open("req-1")));
    expect(next.at(-1)).toEqual({ type: "end", reason: "stop" });
    expect(stub.processes()).toBe(2);
    expect(JSON.stringify(stub.turns[1]!.params.input)).toContain("whole context");
  });

  it.each([false, "error"] as const)(
    "a client that cannot isolate a thread (%s) runs today's turn, and is asked once",
    async (isolates) => {
      const stub = appServer({ isolates });
      const client = new CodexPlanClient(stub.open, "/Users/example/plan");
      for (const request of ["req-1", "req-1"]) {
        const events = await collect(client.run(call(), open(request)));
        expect(texts(events)).toEqual(["click 1 2\n"]);
        expect(events.at(-1)).toEqual({ type: "end", reason: "stop" });
      }
      const starts = stub.methods("thread/start").map((rpc) => rpc.params!);
      expect(starts.filter((params) => params.isolatedDynamicTools === true)).toHaveLength(1);
      expect(starts.at(-1)!.baseInstructions).toBe(SYSTEM);
      // The screen never went to the thread that was not isolated.
      if (isolates === false) {
        expect(stub.turns.some((at) => at.thread === "th-1")).toBe(false);
        expect(stub.unsubscribed()).toContain("th-1");
      }
    },
  );

  it("a plan limit reached while a look waits sends no further screen", async () => {
    const limits = { value: { rateLimits: { primary: { usedPercent: 40 } } } as unknown };
    const stub = appServer({ isolates: true, limits, screen: (at) => [lookCall(at, "call-1")] });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    await collect(client.run(call(), open("req-1")));
    limits.value = { rateLimits: { primary: { usedPercent: 100 } } };
    stub.send([{ method: "account/rateLimits/updated", params: limits.value }]);
    const events = await collect(client.run(call({ jpeg: "SCREEN2" }), open("req-1")));
    expect(events).toEqual([{ type: "end", reason: "error", code: "provider_rate_limited" }]);
    expect(JSON.stringify(stub.seen)).not.toContain("SCREEN2");
    expect(stub.unsubscribed()).toEqual(["th-1"]);
  });

  it("a thread past its context bound is replaced by one with the desktop's own history", async () => {
    const { stub, client, at } = await looking();
    stub.send([tokens(at, MAX_OPEN_CONTEXT_TOKENS, 0)]);
    await collect(client.run(call({ context: "whole context" }), open("req-1")));
    expect(stub.turns[1]!.thread).toBe("th-2");
    expect(JSON.stringify(stub.turns[1]!.params.input)).toContain("whole context");
  });

  it("warms an isolated thread on the turn's tier and uses it for one request", async () => {
    const stub = appServer({ isolates: true, screen: (at) => [lookCall(at, "call-1")] });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    await client.openSession(SESSION, MODEL, SYSTEM, { tier: "faster", openSystem: OPEN_SYSTEM });
    await client.warmSettled(SESSION);
    await collect(client.run(call(), open("req-1", { tier: "faster" })));
    await client.warmSettled(SESSION);
    expect(stub.turns.map((at) => [at.warmup, at.thread, at.params.serviceTierForTurn])).toEqual([
      [true, "th-1", "priority"],
      [false, "th-1", "priority"],
      [true, "th-2", "priority"],
    ]);
    expect(client.stats).toMatchObject({ warmTurns: 1, freshTurns: 0, openTurns: 1 });
  });

  it("warms today's kind of thread when the client cannot isolate one", async () => {
    const stub = appServer();
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    await client.openSession(SESSION, MODEL, SYSTEM, { openSystem: OPEN_SYSTEM });
    await client.warmSettled(SESSION);
    expect(client.prepare(SESSION)).toBe("ready");
    await collect(client.run(call(), open("req-1")));
    expect(client.stats).toMatchObject({ warmTurns: 1, openTurns: 0 });
  });

  it("a late look of a closed thread refuses only that call, never the next request", async () => {
    const stub = appServer({ isolates: true, screen: () => [] });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    const controller = new AbortController();
    const first = collect(client.run(call({ signal: controller.signal }), open("req-1")));
    await stub.next("turn/start");
    controller.abort();
    await first;
    const second = client.run(call(), open("req-2"));
    await second.next();
    const [old, at] = stub.turns;
    stub.send([lookCall(old!, "late")]);
    expect(replies(stub, "late")[0]!.error).toBeDefined();
    stub.send([...message(at!, "m1", ["press #1\n"]), lookCall(at!, "call-1")]);
    expect(await collect(second)).toEqual([
      { type: "text", text: "press #1\n" },
      { type: "end", reason: "stop" },
    ]);
    // A request that names no thread, or one never let go, still refuses every turn.
    stub.send([{ id: "odd", method: "item/tool/call", params: { threadId: "th-unknown" } }]);
    expect(client.lookWaits(SESSION)).toBe(false);
  });

  it("a look after done ends the reply and the thread, so a follow-up starts fresh", async () => {
    let count = 0;
    const stub = appServer({
      isolates: true,
      screen: (at) =>
        ++count === 1
          ? [...message(at, "m1", ["press #1\n", 'done "ok"\n']), lookCall(at, "call-1")]
          : [...message(at, "m1", ["press #2\n"]), lookCall(at, "call-2")],
    });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    const first = await collect(client.run(call(), open("req-1")));
    expect(texts(first)).toEqual(["press #1\n", 'done "ok"\n']);
    expect(first.at(-1)).toEqual({ type: "end", reason: "stop" });
    expect(client.lookWaits(SESSION)).toBe(false);
    expect(replies(stub, "call-1")[0]!.error).toBeDefined();
    expect(stub.unsubscribed()).toEqual(["th-1"]);
    // The desktop halted before that `done`: its retry is carried out.
    const retry = await collect(client.run(call({ context: "whole context" }), open("req-1")));
    expect(texts(retry)).toEqual(["press #2\n"]);
    expect(JSON.stringify(stub.turns[1]!.params.input)).toContain("whole context");
  });

  it("one passing thread/start error costs one screen the open turn, not every later one", async () => {
    const stub = appServer({ isolates: true, screen: answer('say "hi"\n') });
    let fails = 1;
    const passing: CodexOpen = (handlers) => {
      const transport = stub.open(handlers);
      return {
        ...transport,
        write: (text) => {
          const rpc = JSON.parse(text) as Rpc;
          if (rpc.method !== "thread/start" || fails-- <= 0) return transport.write(text);
          const error = { code: -32603, message: "temporary internal error" };
          handlers.line(JSON.stringify({ id: rpc.id, error }));
        },
      };
    };
    const client = new CodexPlanClient(passing, "/Users/example/plan");
    for (const request of ["req-1", "req-2"]) {
      const events = await collect(client.run(call(), open(request)));
      expect(events.at(-1)).toEqual({ type: "end", reason: "stop" });
    }
    expect(
      stub.methods("thread/start").map((rpc) => rpc.params!.isolatedDynamicTools === true),
    ).toEqual([false, true]);
    expect(client.stats).toMatchObject({ openFallbacks: 1, openTurns: 1 });
  });

  it("a cancelled reply that unwinds late leaves the retry of its request alone", async () => {
    const stub = appServer({
      isolates: true,
      screen: (at) => [
        started(at.thread, at.turn, "m1", "commentary"),
        delta_(at.thread, at.turn, "m1", "press #1\n"),
      ],
    });
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    const controller = new AbortController();
    const first = client.run(call({ signal: controller.signal }), open("req-1"));
    await first.next();
    await first.next();
    controller.abort();
    const retry = client.run(call(), open("req-1"));
    await retry.next();
    await retry.next();
    await first.return(undefined);
    const at = stub.turns[1]!;
    stub.send([completedItem(at.thread, at.turn, "m1", "commentary"), lookCall(at, "call-1")]);
    expect(await collect(retry)).toEqual([{ type: "end", reason: "stop" }]);
    expect(client.lookWaits(SESSION)).toBe(true);
  });
});

describe("risk checks", () => {
  const SESSION = "hands-session-1";
  const CHECK = "fixed check text";
  const checking: CodexRunOptions = { session: SESSION, check: true, tier: "faster" };
  const check = (id: string) => ({
    model: MODEL,
    system: CHECK,
    context: `action ${id}`,
    maxOutputTokens: 512,
    signal: new AbortController().signal,
  });
  /** An open session with one thread warmed for checks. */
  async function session(options: Parameters<typeof appServer>[0] = {}) {
    const stub = appServer(options);
    const client = new CodexPlanClient(stub.open, "/Users/example/plan");
    await client.openSession(SESSION, MODEL, SYSTEM, { tier: "faster", checkSystem: CHECK });
    await client.warmSettled(SESSION);
    return { stub, client };
  }
  /** The threads that served checks, and what each was told. */
  const served = (stub: ReturnType<typeof appServer>) =>
    stub.turns.filter((at) => !at.warmup && JSON.stringify(at.params.input).includes("action "));

  it("runs each check on its own thread, warmed on the check text at the saved tier", async () => {
    const { stub, client } = await session({ screen: answer('{"score":0.1}') });
    expect(client.checksReady(SESSION)).toBe(1);
    // The screen's thread came first and stays for a screen.
    expect(stub.methods("thread/start").map((rpc) => rpc.params!.baseInstructions)).toEqual([
      SYSTEM,
      CHECK,
    ]);
    for (const id of ["a", "b"]) {
      expect(texts(await collect(client.run(check(id), checking)))).toEqual(['{"score":0.1}']);
      await client.warmSettled(SESSION);
    }
    expect(served(stub).map((at) => [at.thread, at.params.serviceTierForTurn])).toEqual([
      ["th-2", "priority"],
      ["th-3", "priority"],
    ]);
    expect(stub.unsubscribed()).toEqual(["th-2", "th-3"]);
    expect(client.stats).toMatchObject({ warmChecks: 2, freshChecks: 0, warmTurns: 0 });
    expect(client.warmReady(SESSION)).toBe(true);
    client.closeSession(SESSION);
    expect([...stub.unsubscribed()].sort()).toEqual(["th-1", "th-2", "th-3", "th-4"]);
    // A closed session warms nothing for a late check.
    const before = client.stats.warmupsStarted;
    await collect(client.run(check("c"), checking));
    expect(client.stats.warmupsStarted).toBe(before);
  });

  it("runs three at once beside an open turn, then keeps a thread for each", async () => {
    const { stub, client } = await session({ isolates: true, screen: () => [] });
    const lines = { session: SESSION, lines: LINES };
    const wanted = { request: "req-1", system: "open text", lookContext: "later" };
    const screen = client.run(call(), { ...lines, open: wanted });
    await screen.next();
    const runs = ["a", "b", "c"].map((id) => client.run(check(id), checking));
    await Promise.all(runs.map((run) => run.next()));
    const all = served(stub);
    expect(new Set(all.map((at) => at.thread)).size).toBe(3);
    // Last asked, first answered: none waits for another.
    for (const at of [...all].reverse()) stub.send(answer('{"score":0.2}')(at)!);
    for (const run of runs) expect(texts(await collect(run))).toEqual(['{"score":0.2}']);
    expect(client.stats).toMatchObject({ warmChecks: 1, freshChecks: 2, openTurns: 1 });
    await client.warmSettled(SESSION);
    expect(client.checksReady(SESSION)).toBe(MAX_PLAN_CHECKS);
    // The open turn went on untouched.
    const at = stub.turns.find((each) => JSON.stringify(each.params.input).includes("AAAA"))!;
    stub.send([
      completedItem(at.thread, at.turn, "none", "commentary"),
      turnDone(at.thread, at.turn),
    ]);
    expect(await collect(screen)).toEqual([{ type: "end", reason: "stop" }]);
  });

  it("warms no check thread until a starting screen has gone out", async () => {
    const options = { holdThreads: false, screen: answer('{"score":0.1}') };
    const { stub, client } = await session(options);
    const checkThreads = () =>
      stub.methods("thread/start").filter((rpc) => rpc.params!.baseInstructions === CHECK).length;
    options.holdThreads = true;
    // Another session's screen waits for its thread.
    const reached = stub.next("thread/start");
    const screen = collect(client.run(call()));
    await reached;
    // A check still runs, on its warm thread, and warms no spare beside that screen.
    expect(texts(await collect(client.run(check("a"), checking)))).toEqual(['{"score":0.1}']);
    expect(checkThreads()).toBe(1);
    options.holdThreads = false;
    stub.releaseThreads();
    await screen;
    await client.warmSettled(SESSION);
    expect(checkThreads()).toBe(2);
    expect(client.checksReady(SESSION)).toBe(1);
  });

  /** OpenAI holds this turn's model back; Codex says it asks again by itself. */
  const heldBack = (at: StartedTurn) => ({
    method: "error",
    params: {
      threadId: at.thread,
      turnId: at.turn,
      willRetry: true,
      error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } },
    },
  });
  const STAND_IN = "gpt-6.3-astra";
  /** The threads that were started on the check's text. */
  const checkThreads = (stub: ReturnType<typeof appServer>) =>
    new Set(
      stub
        .methods("thread/start")
        .flatMap((rpc, index) =>
          rpc.params!.baseInstructions === CHECK ? [`th-${index + 1}`] : [],
        ),
    );

  it("a held-back warm-up starts once more on the stand-in, and stops when none is left", async () => {
    let nowMs = 1_000_000;
    const busy = new Set([MODEL]);
    const stub = appServer({
      warmup: (at) => (busy.has(at.params.model as string) ? [heldBack(at)] : answer("done")(at)),
    });
    const make = () =>
      new CodexPlanClient(
        stub.open,
        "/Users/example/plan",
        () => nowMs,
        () => true,
      );
    const client = make();
    await client.openSession(SESSION, MODEL, SYSTEM, { checkSystem: CHECK });
    await client.warmSettled(SESSION);
    const warmed = () => stub.turns.filter((at) => at.warmup).map((at) => at.params.model);
    // The check's thread starts where the screen's ended up.
    expect(warmed()).toEqual([MODEL, STAND_IN, STAND_IN]);
    expect([client.warmReady(SESSION), client.checksReady(SESSION)]).toEqual([true, 1]);
    await collect(client.run(call(), { session: SESSION }));
    expect(client.stats).toMatchObject({ warmTurns: 1, standIns: 1 });
    // The chosen model is free again: the next request is back on it, within the same cap.
    await client.warmSettled(SESSION);
    busy.clear();
    nowMs += 60_001;
    client.prepare(SESSION);
    expect(client.warmReady(SESSION)).toBe(false);
    await collect(client.run(call(), { session: SESSION }));
    expect(stub.turns.filter((at) => !at.warmup).map((at) => at.params.model)).toEqual([
      STAND_IN,
      MODEL,
    ]);
    await client.warmSettled(SESSION);
    const screenWarmups = stub.turns.filter(
      (at) => at.warmup && !checkThreads(stub).has(at.thread),
    ).length;
    expect(screenWarmups).toBeLessThanOrEqual(2 + MAX_UNUSED_WARMUPS);
    expect(client.warmReady(SESSION)).toBe(true);
    client.close();
    // Every model held back: one warm-up each, then Codex waits by itself.
    stub.turns.length = 0;
    for (const id of [MODEL, STAND_IN]) busy.add(id);
    const stuck = make();
    void stuck.openSession(SESSION, MODEL, SYSTEM);
    await vi.waitFor(() => expect(stub.turns).toHaveLength(2));
    for (let index = 0; index < 5; index++) stuck.prepare(SESSION);
    for (let index = 0; index < 50; index++) await Promise.resolve();
    expect(warmed()).toEqual([MODEL, STAND_IN]);
    stuck.close();
  });

  describe("a stand-in's own limit", () => {
    const FULL = { limitName: "GPT-6.3-Astra", primary: { usedPercent: 100 } };
    /** A plan with room and bought credits; `bucket` is the stand-in's own limit. */
    const plan = (bucket?: Record<string, unknown>, id = "codex_astra") => ({
      ordinaryUsageAllowed: true,
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: { usedPercent: 30 },
          credits: { hasCredits: true, unlimited: false, balance: "50" },
        },
        ...(bucket === undefined ? {} : { [id]: { limitId: id, ...bucket } }),
      },
    });
    const updated = (rateLimits: Record<string, unknown>) => ({
      method: "account/rateLimits/updated",
      params: { rateLimits },
    });
    /** OpenAI holds the first screen of the chosen model back, and answers every later one. */
    const setup = (value: unknown, warmup?: Script) => {
      const limits = { value };
      const clock = { now: 1_000_000 };
      let screens = 0;
      const options = {
        limits,
        holdThreads: false,
        isolates: true,
        ...(warmup === undefined ? {} : { warmup }),
        screen: ((at) =>
          (screens += 1) === 1 ? [heldBack(at)] : answer("done\n")(at)) satisfies Script,
      };
      const stub = appServer(options);
      const client = new CodexPlanClient(
        stub.open,
        "/Users/example/plan",
        () => clock.now,
        () => true,
      );
      const ran = () => stub.turns.map((at) => at.params.model);
      return { limits, clock, options, stub, client, ran };
    };

    it.each<[string, unknown, string]>([
      ["full", plan(FULL), MODEL],
      ["full, named by its id alone", plan({ primary: FULL.primary }, "gpt-6_3-astra"), MODEL],
      [
        "full in its longer window",
        plan({ ...FULL, primary: null, secondary: FULL.primary }),
        MODEL,
      ],
      [
        "marked reached",
        plan({ ...FULL, primary: { usedPercent: 60 }, rateLimitReachedType: "rate_limit_reached" }),
        MODEL,
      ],
      [
        "marked reached with no window",
        plan({ ...FULL, primary: null, spendControlReached: true }),
        MODEL,
      ],
      // As for a chosen model: only its own used-up limit counts.
      ["not reported", plan(), STAND_IN],
      ["not full", plan({ ...FULL, primary: { usedPercent: 99 } }), STAND_IN],
      ["reset since", plan({ ...FULL, primary: { usedPercent: 100, resetsAt: 900 } }), STAND_IN],
      ["another model's", plan({ ...FULL, limitName: "GPT-6-Luna" }), STAND_IN],
    ])("%s", async (_name, value, expected) => {
      const { client, stub, ran } = setup(value);
      const events = collect(client.run(call()));
      await vi.waitFor(() => expect(stub.turns).toHaveLength(expected === MODEL ? 1 : 2));
      expect(client.answering(MODEL)).toBe(expected);
      // With no stand-in the request stays on the chosen model, where Codex asks again by itself.
      if (expected === MODEL) stub.send(answer("done\n")(stub.turns[0]!)!);
      expect(texts(await events)).toEqual(["done\n"]);
      expect(ran()).toEqual(expected === MODEL ? [MODEL] : [MODEL, STAND_IN]);
    });

    it("stops the warm-ups for a screen and for a risk check too", async () => {
      const { client, stub, ran } = setup(plan(FULL), (at) =>
        at.params.model === MODEL ? [heldBack(at)] : answer("done")(at),
      );
      void client.openSession(SESSION, MODEL, SYSTEM, { checkSystem: CHECK });
      await vi.waitFor(() => expect(stub.turns).toHaveLength(1));
      const checked = collect(client.run(check("a"), checking));
      await vi.waitFor(() => expect(stub.turns.length).toBeGreaterThan(1));
      for (let index = 0; index < 50; index++) await Promise.resolve();
      expect(new Set(ran())).toEqual(new Set([MODEL]));
      client.close();
      await checked;
    });

    it("is kept up to date by the updates Codex sends, also past one for the plan", async () => {
      const { client, ran, stub } = setup(plan({ ...FULL, primary: { usedPercent: 40 } }));
      await collect(client.run(call()));
      expect(ran()).toEqual([MODEL, STAND_IN]);
      expect(client.answering(MODEL)).toBe(STAND_IN);
      stub.send([updated({ limitId: "codex_astra", primary: { usedPercent: 100 } })]);
      expect(client.answering(MODEL)).toBe(MODEL);
      stub.send([updated({ limitId: "codex", primary: { usedPercent: 31 } })]);
      expect(client.answering(MODEL)).toBe(MODEL);
      // It says nothing about the plan's own limit.
      expect(client.lastLimit()?.reached).toBe(false);
    });

    it("an old reading is taken again before a stand-in is asked", async () => {
      const { client, clock, limits, ran, stub } = setup(
        plan({ ...FULL, primary: { usedPercent: 40 } }),
      );
      await client.openSession(SESSION, MODEL, SYSTEM);
      clock.now += 30_000;
      await collect(client.run(call()));
      stub.turns.length = 0;
      // The chosen model is still held back, and other work used the stand-in's limit up.
      clock.now += 31_000;
      limits.value = plan(FULL);
      expect(client.answering(MODEL)).toBe(STAND_IN);
      expect(texts(await collect(client.run(call())))).toEqual(["done\n"]);
      expect(ran()).toEqual([MODEL]);
    });

    it.each<[string, CodexRunOptions]>([
      ["a turn for one screen", {}],
      [
        "an open turn",
        {
          session: SESSION,
          lines: LINES,
          open: { request: "req-1", system: "open system text", lookContext: "next" },
        },
      ],
    ])("used up while the thread of %s starts: no screen goes to it", async (_name, run) => {
      const { client, options, ran, stub } = setup(plan({ ...FULL, primary: { usedPercent: 40 } }));
      await collect(client.run(call(), run));
      options.holdThreads = true;
      const starts = stub.next("thread/start");
      const events = collect(client.run(call(), run));
      expect((await starts).params!.model).toBe(STAND_IN);
      options.holdThreads = false;
      stub.send([updated({ limitId: "codex_astra", primary: { usedPercent: 100 } })]);
      stub.releaseThreads();
      expect(texts(await events)).toEqual(["done\n"]);
      expect(ran()).toEqual([MODEL, STAND_IN, MODEL]);
    });
  });

  it("a check never takes a thread that was warmed for another model while it waited", async () => {
    let nowMs = 1_000_000;
    const limits = { value: fullButAllowed() as unknown };
    let screens = 0;
    const stub = appServer({
      limits,
      screen: (at) => {
        const text = JSON.stringify(at.params.input);
        if (text.includes("action ")) return answer('{"score":0.1}')(at);
        return (screens += 1) === 1 ? null : answer("done\n")(at);
      },
    });
    /** Limit replies held back, so a check waits between its start and its thread. */
    const held: string[] = [];
    let holding = false;
    let release: (text: string) => void = () => undefined;
    const open: CodexOpen = (handlers) => {
      const inner = stub.open(handlers);
      release = inner.write;
      return {
        ...inner,
        write: (text) => {
          const { method } = JSON.parse(text) as Rpc;
          if (holding && method === "account/rateLimits/read") held.push(text);
          else inner.write(text);
        },
      };
    };
    const client = new CodexPlanClient(
      open,
      "/Users/example/plan",
      () => nowMs,
      () => true,
    );
    await client.openSession(SESSION, MODEL, SYSTEM, { checkSystem: CHECK });
    await client.warmSettled(SESSION);
    const sent = stub.next("turn/start");
    const screen = collect(client.run(call(), { session: SESSION }));
    await sent;
    await vi.waitFor(() => expect(client.warmReady(SESSION)).toBe(true));
    // The check waits for a new limit reading.
    nowMs += LIMIT_READING_FRESH_MS + 1;
    holding = true;
    const waiting = collect(client.run(check("a"), checking));
    await vi.waitFor(() => expect(held).toHaveLength(1));
    holding = false;
    stub.send([
      {
        method: "account/rateLimits/updated",
        params: { rateLimits: { limitId: "codex", primary: { usedPercent: 40 } } },
      },
      // Meanwhile the chosen model is held back, and the session's threads move.
      heldBack(stub.turns.find((at) => !at.warmup)!),
    ]);
    await screen;
    await client.warmSettled(SESSION);
    expect(client.checksReady(SESSION)).toBe(1);
    release(held[0]!);
    expect(texts(await waiting)).toEqual(['{"score":0.1}']);
    const models = new Map(
      stub.methods("thread/start").map((rpc, index) => [`th-${index + 1}`, rpc.params!.model]),
    );
    for (const at of stub.turns) expect(at.params.model).toBe(models.get(at.thread));
    client.close();
  });

  it("every check passes the plan limit, on a warm thread too", async () => {
    const limits = { value: { rateLimits: { primary: { usedPercent: 40 } } } as unknown };
    const { stub, client } = await session({ limits });
    limits.value = { rateLimits: { primary: { usedPercent: 100 } } };
    stub.send([{ method: "account/rateLimits/updated", params: limits.value }]);
    const runs = ["a", "b", "c"].map((id) => collect(client.run(check(id), checking)));
    for (const events of await Promise.all(runs))
      expect(events).toEqual([{ type: "end", reason: "error", code: "provider_rate_limited" }]);
    expect(served(stub)).toEqual([]);
  });
});
