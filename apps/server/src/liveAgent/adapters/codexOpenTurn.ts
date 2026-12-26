/**
 * One model turn that stays open for a whole request (increment 2021, D-1). The model writes
 * command lines as message text and calls the one tool, `look`, when it needs the screen. The
 * desktop's `/turn` reply ends there, cleanly, while the call waits; the next `/turn` answers it
 * with the new screen and the model writes on, in the same turn on the same thread.
 *
 * Lines: a complete line leaves as soon as it parses, in every phase, since the messages before a
 * tool call arrive as commentary. A last line without a newline is complete only once its message
 * completes; one that is cut (a cancel, an error, the output cap) never leaves. Prose and notes
 * are dropped here, and nothing follows `done`: a `look` after it ends the reply and the thread.
 *
 * Safety: the thread is isolated (`isolatedDynamicTools`, no environment, no MCP, no built-in
 * tool), so `look` is all it holds. Any other tool, item or server request, a second call while
 * one waits, a message with a delivery, or two messages at once refuses the turn and closes the
 * thread. A close interrupts the turn, refuses a waiting call and lets the thread go, with every
 * screen in it. The thread belongs to one request id of one session and never serves another.
 */
import { parseCommandLine } from "@specweave-studio/shared/liveAgent/commandLines";
import type { LiveAgentTurnError } from "@specweave-studio/shared/liveAgent/protocol";

import type { PlannerEvent } from "./stream.ts";

/** A waiting `look`, or a finished turn with no `done`, is let go after this long. */
export const OPEN_FOLLOW_UP_MS = 45_000;
/** Screens one open thread may be shown after its first. */
export const MAX_OPEN_LOOKS = 60;
/** Context size after which the next step starts a new thread with the desktop's own history. */
export const MAX_OPEN_CONTEXT_TOKENS = 100_000;
/** Characters per token used to bound the plan's output, which the app-server cannot cap. */
const CHARS_PER_TOKEN = 4;

/** The one tool of an open thread. Stable text: it is the head of the cached prefix. */
export const LOOK_TOOL = {
  type: "function",
  name: "look",
  description:
    "Runs the command lines you wrote, then returns the new screenshot, the new element table and how each line went.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
} as const;

/** The developer message of an open thread, which an isolated thread must name. */
export const OPEN_DEVELOPER_TEXT =
  "Act on the screen only by writing command lines as plain text. The only tool is look.";

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : null;

const PHASES = new Set<unknown>(["commentary", "partial_answer", "final_answer"]);

/** What one request's thread is bound to. Any difference starts a new thread. */
export interface OpenKey {
  readonly session: string;
  readonly request: string;
  readonly model: string;
  readonly effort: string | null;
  /** The service tier sent on the wire. */
  readonly tier: string;
  readonly system: string;
}

/** The frame the model sees now: a line parses on it or is rejected by the desktop. */
export interface OpenFrame {
  readonly width: number;
  readonly height: number;
  readonly elements: readonly number[];
  readonly grid: boolean;
}

export interface OpenStep {
  readonly context: string;
  readonly jpeg: string;
  readonly frame: OpenFrame;
  readonly maxOutputTokens: number;
  readonly signal: AbortSignal;
  readonly push: (event: PlannerEvent) => void;
}

/** The app-server as an open turn needs it. Every call is a no-op or rejects once it is gone. */
export interface OpenHost {
  readonly request: (
    method: string,
    params: unknown,
    signal?: AbortSignal,
    late?: (result: Rec) => void,
  ) => Promise<Rec>;
  readonly answer: (id: unknown, result: unknown) => void;
  readonly refuse: (id: unknown) => void;
  readonly failure: (error: unknown) => LiveAgentTurnError;
  /** Whether OpenAI holds this model back and another one can answer instead. */
  readonly heldBack: (error: unknown, model: string) => boolean;
  /** Unsubscribes the thread and forgets this turn. */
  readonly closed: (turn: OpenTurn) => void;
}

const UNAVAILABLE = { type: "end", reason: "error", code: "provider_unavailable" } as const;

type Phase = "idle" | "running" | "waiting" | "closed";

export class OpenTurn {
  readonly key: OpenKey;
  readonly thread: string;
  private readonly host: OpenHost;
  private phase: Phase = "idle";
  private turnId: string | null = null;
  /** Messages that arrive before `turn/start` answers, replayed once its id is known. */
  private early: (() => void)[] | null = null;
  /** The calls among them, refused when the turn closes first. */
  private earlyCalls: unknown[] = [];
  private step: OpenStep | null = null;
  private written = 0;
  /** The id of the `look` call that waits, once it came. */
  private call: { readonly id: unknown } | null = null;
  /** Tool calls the model started since the last answer. */
  private calls = 0;
  private looks = 0;
  private shown = 0;
  /** Each message of this turn: its text not yet released, or null once it completed. */
  private readonly items = new Map<string, string | null>();
  /** Messages with text that came as deltas. */
  private readonly streamed = new Set<string>();
  /** A `done` or hand-off line left: nothing after it counts. */
  private done = false;
  private contextTokens = 0;
  private usage: { input: number; output: number; cached: number | null } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private interrupted = false;

  constructor(host: OpenHost, key: OpenKey, thread: string) {
    this.host = host;
    this.key = key;
    this.thread = thread;
  }

  /** Whether the next step of this request may go on here. */
  serves(key: OpenKey): boolean {
    return (
      (this.phase === "waiting" || this.phase === "idle") &&
      this.looks < MAX_OPEN_LOOKS &&
      this.contextTokens <= MAX_OPEN_CONTEXT_TOKENS &&
      (Object.keys(key) as (keyof OpenKey)[]).every((name) => key[name] === this.key[name])
    );
  }

  /** Screens shown so far: a caller that sees it change knows another reply took this turn. */
  get screens(): number {
    return this.shown;
  }

  get waiting(): boolean {
    return this.phase === "waiting";
  }

  /** Shows the model a screen: the answer to its waiting `look`, else a new turn. */
  async show(step: OpenStep): Promise<void> {
    if (this.phase !== "waiting" && this.phase !== "idle") throw new Error("open turn busy");
    this.stopTimer();
    this.shown += 1;
    this.step = step;
    this.written = 0;
    this.calls = 0;
    const image = `data:image/jpeg;base64,${step.jpeg}`;
    if (this.phase === "waiting") {
      const { id } = this.call!;
      this.call = null;
      this.looks += 1;
      this.phase = "running";
      this.host.answer(id, {
        contentItems: [
          { type: "inputText", text: step.context },
          { type: "inputImage", imageUrl: image },
        ],
        success: true,
      });
      return;
    }
    if (this.turnId !== null) this.looks += 1;
    this.phase = "running";
    this.turnId = null;
    this.items.clear();
    this.streamed.clear();
    this.done = false;
    const early: (() => void)[] = [];
    this.early = early;
    // A turn whose start answers after a cancel is interrupted as soon as its id is known.
    const interruptLate = (result: Rec) => {
      const late = rec(result.turn)?.id;
      if (typeof late !== "string" || this.turnId !== null) return;
      this.turnId = late;
      this.interrupt();
    };
    const started = await this.host.request(
      "turn/start",
      {
        threadId: this.thread,
        model: this.key.model,
        ...(this.key.effort === null ? {} : { effort: this.key.effort }),
        serviceTierForTurn: this.key.tier,
        input: [
          { type: "text", text: step.context, text_elements: [] },
          { type: "image", url: image },
        ],
      },
      step.signal,
      interruptLate,
    );
    const id = rec(started.turn)?.id;
    if (typeof id !== "string") throw new Error("no turn id");
    this.turnId = id;
    this.early = null;
    this.earlyCalls = [];
    // Closed while it started: the turn is over before it wrote anything.
    if (this.isClosed()) return this.interrupt();
    for (const replay of early) replay();
  }

  private isClosed(): boolean {
    return this.phase === "closed";
  }

  /** Lets the thread go now. A step still open ends as unavailable. */
  close(end: PlannerEvent = UNAVAILABLE): void {
    if (this.phase === "closed") return;
    const step = this.step;
    const live = this.phase === "running" || this.phase === "waiting";
    this.phase = "closed";
    this.stopTimer();
    this.step = null;
    // The turn stops before its call is refused, so the model never writes on from the refusal.
    if (live) this.interrupt();
    if (this.call !== null) this.host.refuse(this.call.id);
    this.call = null;
    for (const id of this.earlyCalls) this.host.refuse(id);
    this.earlyCalls = [];
    this.items.clear();
    this.usage = null;
    this.host.closed(this);
    step?.push(end);
  }

  /** The turn may not go on: the step ends as refused and the thread closes. */
  refuse(): void {
    this.close({ type: "end", reason: "refused", code: "provider_bad_output" });
  }

  /** The process is gone, with the thread in it. */
  gone(): void {
    this.close(UNAVAILABLE);
  }

  private interrupt(): void {
    if (this.interrupted || this.turnId === null) return;
    this.interrupted = true;
    this.host
      .request("turn/interrupt", { threadId: this.thread, turnId: this.turnId })
      .catch(() => undefined);
  }

  /** A tool call from the app-server. False: not one this turn takes, so it is refused. */
  toolCall(id: unknown, params: Rec): boolean {
    if (this.early !== null) {
      this.earlyCalls.push(id);
      this.early.push(() => {
        if (!this.toolCall(id, params)) {
          this.host.refuse(id);
          this.refuse();
        }
      });
      return true;
    }
    if (
      this.phase !== "running" ||
      this.call !== null ||
      params.tool !== LOOK_TOOL.name ||
      (params.namespace !== null && params.namespace !== undefined) ||
      params.turnId !== this.turnId
    )
      return false;
    this.call = { id };
    this.wait();
    return true;
  }

  /** Ends the reply once the call waits and every message before it is whole. */
  private wait(): void {
    if (this.call === null || this.phase !== "running" || this.openItem() !== null) return;
    if (this.done) return this.finish();
    this.phase = "waiting";
    this.settle();
  }

  private openItem(): string | null {
    for (const [id, text] of this.items) if (text !== null) return id;
    return null;
  }

  /** The step's clean end. The thread stays for the next step of this request, for a while. */
  private settle(): void {
    const step = this.step;
    this.step = null;
    this.startTimer();
    this.pushUsage(step);
    step?.push({ type: "end", reason: "stop" });
  }

  /**
   * The request is over after `done` or a hand-off, also when the model looks again: the reply
   * ends cleanly and the thread goes. A desktop that did not act on the `done` starts fresh.
   */
  private finish(): void {
    this.pushUsage(this.step);
    this.close({ type: "end", reason: "stop" });
  }

  private pushUsage(step: OpenStep | null): void {
    if (this.usage === null || step === null) return;
    const { input, output, cached } = this.usage;
    this.usage = null;
    step.push({
      type: "usage",
      inputTokens: input,
      outputTokens: output,
      ...(cached === null ? {} : { cachedInputTokens: cached }),
    });
  }

  private startTimer(): void {
    // @effect-diagnostics-next-line globalTimers:off - a plain class; the timer ends with the turn.
    const timer = setTimeout(() => this.close(), OPEN_FOLLOW_UP_MS);
    (timer as { unref?: () => void }).unref?.();
    this.timer = timer;
  }

  private stopTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Sends one complete line when it is a command, or anything else the desktop must judge. */
  private line(raw: string): void {
    const step = this.step;
    if (step === null || this.done) return;
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const parsed = parseCommandLine(text, step.frame, {
      grid: step.frame.grid,
      elements: step.frame.elements,
    });
    if (parsed.kind === "note" || parsed.kind === "prose") return;
    // Whole lines only: the one that would pass the cap is dropped, never cut.
    if (this.written + text.length + 1 > step.maxOutputTokens * CHARS_PER_TOKEN)
      return this.close({ type: "end", reason: "length" });
    this.written += text.length + 1;
    if (parsed.kind === "done" || parsed.kind === "handoff") this.done = true;
    step.push({ type: "text", text: `${text}\n` });
  }

  private write(item: string, text: string): void {
    let rest = (this.items.get(item) ?? "") + text;
    for (let nl = rest.indexOf("\n"); nl >= 0; nl = rest.indexOf("\n")) {
      this.line(rest.slice(0, nl));
      if (this.isClosed()) return;
      rest = rest.slice(nl + 1);
    }
    this.items.set(item, rest);
    if (this.step !== null && rest.length > this.step.maxOutputTokens * CHARS_PER_TOKEN)
      this.close({ type: "end", reason: "length" });
  }

  notify(method: string, params: Rec): void {
    if (this.phase === "closed") return;
    if (this.early !== null) {
      this.early.push(() => this.notify(method, params));
      return;
    }
    // The warm-up turn, or an earlier turn of this thread.
    if (typeof params.turnId === "string" && params.turnId !== this.turnId) return;
    switch (method) {
      case "item/started":
      case "item/completed":
        return this.item(method === "item/completed", rec(params.item));
      case "item/agentMessage/delta": {
        const { itemId, delta } = params;
        if (params.turnId !== this.turnId || typeof itemId !== "string") return;
        if (typeof delta !== "string" || this.items.get(itemId) === null) return this.refuse();
        const open = this.openItem();
        if (delta === "") return;
        // Text while a call waits, or beside another open message, has no order to run in.
        if (this.phase !== "running" || (open !== null && open !== itemId)) return this.refuse();
        this.streamed.add(itemId);
        return this.write(itemId, delta);
      }
      case "thread/tokenUsage/updated": {
        const last = rec(rec(params.tokenUsage)?.last);
        const count = (value: unknown) =>
          Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
        const input = count(last?.inputTokens);
        const output = count(last?.outputTokens);
        if (input === null || output === null) return;
        this.contextTokens = input + output;
        const cached = count(last?.cachedInputTokens);
        const before = this.usage;
        // Usage that comes after its reply ended is added to the next one.
        this.usage = {
          input: (before?.input ?? 0) + input,
          output: (before?.output ?? 0) + output,
          cached:
            cached === null && (before?.cached ?? null) === null
              ? null
              : (cached ?? 0) + (before?.cached ?? 0),
        };
        return;
      }
      case "turn/completed": {
        const turn = rec(params.turn);
        if (turn?.id !== this.turnId) return;
        // Over: nothing is left to interrupt.
        this.interrupted = true;
        if (turn?.status !== "completed")
          return this.close({
            type: "end",
            reason: "error",
            code: this.host.failure(turn?.error),
          });
        // A message still open, or a call nobody answered: the answer is not whole.
        if (this.phase !== "running" || this.call !== null || this.openItem() !== null)
          return this.close({ type: "end", reason: "error", code: "provider_bad_output" });
        this.interrupted = false;
        this.phase = "idle";
        return this.done ? this.finish() : this.settle();
      }
      case "error":
        if (this.host.heldBack(params.error, this.key.model))
          return this.close({ type: "end", reason: "error", code: "provider_rate_limited" });
        // Codex asks the service again by itself. Lines that left may have run already, so an
        // answer that would write them a second time ends here instead.
        if (params.willRetry === true && this.written === 0 && this.call === null) {
          this.calls = 0;
          for (const id of this.items.keys()) this.items.set(id, null);
          return;
        }
        return this.close({
          type: "end",
          reason: "error",
          code: this.host.failure(params.error),
        });
    }
  }

  private item(completed: boolean, item: Rec | null): void {
    if (item?.type === "userMessage" || item?.type === "reasoning") return;
    if (item?.type === "dynamicToolCall") {
      if (item.tool !== LOOK_TOOL.name) return this.refuse();
      // Two calls from one answer: neither is safe to answer.
      if (!completed && ++this.calls > 1) return this.refuse();
      return;
    }
    // Any other item means the model tried to act. A delivery is a user-message tool's.
    if (item?.type !== "agentMessage" || (item.delivery ?? null) !== null) return this.refuse();
    if (typeof item.id !== "string") return;
    if ((item.phase ?? null) !== null && !PHASES.has(item.phase)) return this.refuse();
    const known = this.items.get(item.id);
    if (!completed) {
      if (known !== undefined) return;
      const open = this.openItem();
      if (open !== null || this.phase !== "running") return this.refuse();
      this.items.set(item.id, "");
      return;
    }
    if (known === null) return this.refuse();
    // A message that came whole, with no delta, is written here.
    if (!this.streamed.has(item.id) && typeof item.text === "string" && item.text !== "") {
      this.write(item.id, item.text);
      if (this.isClosed()) return;
    }
    const last = this.items.get(item.id) ?? "";
    this.items.set(item.id, null);
    if (last.trim() !== "") this.line(last);
    if (!this.isClosed()) this.wait();
  }
}
