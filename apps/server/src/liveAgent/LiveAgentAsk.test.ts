import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  askAnswer,
  askText,
  handoffKey,
  makeAsk,
  makePort,
  plainQuestion,
} from "./LiveAgentAsk.ts";

const question = {
  id: "month",
  header: "Month",
  question: "Which month should I compare?",
  options: [
    { label: "March", description: "The last full month", value: "2026-03" },
    { label: "April", description: "This month" },
  ],
};
const target = { projectId: "p", threadId: "t" } as never;
const key = handoffKey("session-1", "request-1");
const first = `voice-message:${key}`;

/** One conversation: the request's run asked with a card and ended, the way `ask_user` does. */
function conversation(card: { id: string; type?: string; questions?: readonly object[] }) {
  const state = {
    messages: [{ id: first, role: "user", runId: "run-1", text: "Compare my invoices" }],
    runs: [{ id: "run-1", status: "completed" }],
    requests: [{ id: card.id, status: "pending" }],
    turnItems: [
      {
        type: card.type ?? "user_input_request",
        runId: "run-1",
        requestId: card.id,
        questions: card.questions ?? [question],
      },
    ],
    commands: [] as Array<{ answers?: Record<string, unknown>; requestId: string }>,
  };
  const threads = {
    getProjectThreadRecords: (
      _target: unknown,
      _fields: unknown,
      filter: {
        messageIds?: string[];
        messageRunIds?: string[];
        messageRoles?: string[];
        runIds?: string[];
        turnItemRunIds?: string[];
      },
    ) =>
      Effect.sync(() => ({
        messages: state.messages.filter(
          (m) =>
            (filter.messageIds?.includes(m.id) ?? true) &&
            (filter.messageRunIds?.includes(m.runId) ?? true) &&
            (filter.messageRoles?.includes(m.role) ?? true),
        ),
        runs: state.runs.filter((r) => filter.runIds?.includes(r.id) ?? true),
        turnItems: state.turnItems.filter((i) => filter.turnItemRunIds?.includes(i.runId) ?? true),
        runtimeRequests: state.requests,
      })),
    dispatch: (command: (typeof state.commands)[number]) =>
      Effect.sync(() => {
        state.commands.push(command);
        state.requests[0]!.status = "resolved";
        const text = String(Object.values(command.answers ?? {})[0]);
        state.messages.push({ id: `async-answer:${card.id}`, role: "user", runId: "run-2", text });
        state.runs.push({ id: "run-2", status: "running" });
      }),
  };
  return { state, ask: makeAsk(makePort(threads as never, Effect.succeed(target))) };
}

describe("a question from the assistant", () => {
  it.effect("reaches the bar, takes one reviewed answer and brings the final answer", () =>
    Effect.gen(function* () {
      const { state, ask: made } = conversation({ id: "ask-1" });
      const ask = yield* made;
      expect(yield* ask.status("session-1", "request-1")).toEqual({
        state: "needs-you",
        ask: {
          id: "ask-1",
          text: "The assistant asks: Which month should I compare? Choices: March; April.",
        },
      });
      expect(yield* ask.answer("session-1", "request-1", "another-card", "March")).toBe(
        "not_found",
      );
      expect(state.commands).toEqual([]);
      expect(yield* ask.answer("session-1", "request-1", "ask-1", "march.")).toEqual({
        state: "queued",
      });
      expect(state.commands).toMatchObject([
        {
          type: "runtime-request.respond",
          requestId: "ask-1",
          answers: { month: "2026-03" },
          answeredBy: { presence: "person", route: "own-app" },
        },
      ]);
      expect(yield* ask.status("session-1", "request-1")).toEqual({ state: "working" });
      expect(yield* ask.answer("session-1", "request-1", "ask-1", "April")).toBe("not_found");
      state.runs[1]!.status = "completed";
      state.messages.push({
        id: "a",
        role: "assistant",
        runId: "run-2",
        text: "March is higher.",
      });
      expect(yield* ask.status("session-1", "request-1")).toEqual({
        state: "done",
        answer: "March is higher.",
      });
    }),
  );

  it.effect("keeps approvals and person-only cards in the chat", () =>
    Effect.gen(function* () {
      for (const card of [
        { id: "approval-1", type: "approval_request" },
        { id: "payment:v1:abc:1" },
        { id: "gmail-send:v1:t:abc" },
        { id: "turn-item:secret-request:1" },
        { id: "ask-2", questions: [question, question] },
        { id: "ask-3", questions: [{ ...question, allowCustomAnswer: false }] },
      ]) {
        const { state, ask: made } = conversation(card);
        const ask = yield* made;
        expect(yield* ask.status("session-1", "request-1"), card.id).toEqual({
          state: "needs-you",
        });
        expect(yield* ask.answer("session-1", "request-1", card.id, "yes")).toBe("not_found");
        expect(state.commands).toEqual([]);
      }
    }),
  );

  it("shows only a whole question, and sends other words exactly as reviewed", () => {
    const long = { ...question, question: "Why? ".repeat(400) };
    expect(plainQuestion("ask-1", [long])).toBe(long);
    expect(askText(long)).toBeNull();
    expect(askAnswer(question, "March and April")).toBe("March and April");
  });
});
