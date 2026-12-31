import { RuntimeRequestId, ThreadId, TurnItemId } from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { DecisionCard, type AnsweredQuestionItem } from "./DecisionCard";

const at = DateTime.makeUnsafe("2026-10-10T18:35:00.000Z");

const answeredByAgent = {
  id: TurnItemId.make("turn-item:ask"),
  threadId: ThreadId.make("thread-1"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: at,
  completedAt: at,
  updatedAt: at,
  type: "user_input_request",
  requestId: RuntimeRequestId.make("ask-user:1"),
  responseMode: "message",
  questions: [
    {
      id: "q1",
      header: "Disk",
      question: "Clear regenerable caches on the M4 to free disk space?",
      options: [{ label: "Clear caches", description: "Frees space" }],
    },
  ],
  questionAnswer: {
    requestId: "ask-user:1",
    answers: { q1: "Only Xcode caches" },
    attachmentsByQuestionId: {},
    answeredByThreadId: "thread-2",
  },
} as unknown as AnsweredQuestionItem;

describe("DecisionCard", () => {
  // An older record has only the thread marker, no `answeredBy`.
  it("never credits the person with an agent's answer, and names who asked", () => {
    const markup = renderToStaticMarkup(
      <DecisionCard item={answeredByAgent} askedBy="Coordinator" defaultExpanded />,
    );
    expect(markup).toContain("Answered by an agent");
    expect(markup).toContain("An agent replied");
    expect(markup).toMatch(/data-decision-asker[^>]*>Coordinator asked</);
  });
});
