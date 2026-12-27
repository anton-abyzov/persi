import type { OrchestrationV2TurnItem } from "@specweave-studio/contracts";
import { NodeId, ProviderThreadId, RunId } from "@specweave-studio/contracts";
import {
  SAFEGUARD_REFUSAL_FAILURE_CODE,
  SAFEGUARD_REFUSAL_MESSAGE,
} from "@specweave-studio/shared/orchestrationV2ThreadError";
import { describe, expect, it } from "vite-plus/test";

import { safeguardRefusalState, withoutRefusedRuns } from "./safeguardRefusal.ts";

const claudeThread = ProviderThreadId.make("provider-thread:claude");
const run = (ordinal: number, status: "completed" | "failed") => ({
  id: RunId.make(`run:${ordinal}`),
  status,
  rootNodeId: NodeId.make(`node:${ordinal}:root`),
});
const attempt = (ordinal: number, nativeThreadId: string, providerThreadId = claudeThread) => ({
  runId: RunId.make(`run:${ordinal}`),
  providerThreadId,
  nativeThreadId,
});
const error = (ordinal: number, code: string, message: string, node = `node:${ordinal}:root`) =>
  ({
    type: "error",
    runId: RunId.make(`run:${ordinal}`),
    nodeId: NodeId.make(node),
    failure: { class: "provider_error", code, message, retryable: null },
  }) as unknown as OrchestrationV2TurnItem;
const refusal = (ordinal: number, node?: string) =>
  error(ordinal, SAFEGUARD_REFUSAL_FAILURE_CODE, SAFEGUARD_REFUSAL_MESSAGE, node);
const reply = (ordinal: number, text: string) =>
  ({
    type: "assistant_message",
    runId: RunId.make(`run:${ordinal}`),
    nodeId: NodeId.make(`node:${ordinal}:reply`),
    text,
  }) as unknown as OrchestrationV2TurnItem;
const providerThread = (nativeId: string | null) => ({
  id: claudeThread,
  nativeThreadRef: nativeId === null ? null : { nativeId },
});

describe("safeguardRefusalState", () => {
  it("finds a declined turn in the current native session, however many runs came after", () => {
    const state = safeguardRefusalState({
      history: [run(1, "completed"), run(2, "failed"), run(3, "completed"), run(4, "failed")],
      attempts: [
        attempt(1, "native-a"),
        attempt(2, "native-a"),
        // Another provider answered in between; a later failure was no refusal.
        attempt(3, "native-other", ProviderThreadId.make("provider-thread:other")),
        attempt(4, "native-a"),
      ],
      items: [refusal(2), error(4, "provider_open_failed", "The provider session did not open.")],
      providerThread: providerThread("native-a"),
    });
    expect(state.sessionHoldsRefusal).toBe(true);
    expect([...state.refusedRunIds]).toEqual(["run:2"]);
  });

  it("reads a refusal stored before it had its own code", () => {
    const stored = "Claude gave up after repeated API errors.";
    const state = safeguardRefusalState({
      history: [run(1, "failed"), run(2, "failed"), run(3, "completed")],
      attempts: [attempt(1, "native-a"), attempt(2, "native-a"), attempt(3, "native-a")],
      items: [
        reply(1, "API Error: Opus 5.5's safeguards flagged this session (https://example.test)."),
        error(1, "api_error", stored),
        // The same generic failure without the CLI's refusal sentence is not one.
        reply(2, "API Error: 500 Internal server error."),
        error(2, "api_error", stored),
        // Nor is a completed run that only quotes the sentence.
        reply(3, "API Error: the model's safeguards flagged this message, the log says."),
      ],
      providerThread: providerThread("native-a"),
    });
    expect([...state.refusedRunIds]).toEqual(["run:1"]);
    expect(state.sessionHoldsRefusal).toBe(true);
  });

  it("leaves another provider thread's refusals out of this one's state", () => {
    const state = safeguardRefusalState({
      history: [run(1, "failed")],
      attempts: [attempt(1, "native-x", ProviderThreadId.make("provider-thread:other"))],
      items: [refusal(1)],
      providerThread: providerThread("native-x"),
    });
    expect(state).toEqual({ refusedRunIds: new Set(), sessionHoldsRefusal: false });
  });

  it("stops once the thread runs in a fresh native session", () => {
    const state = safeguardRefusalState({
      history: [run(1, "completed"), run(2, "failed"), run(3, "completed")],
      attempts: [attempt(1, "native-a"), attempt(2, "native-a"), attempt(3, "native-b")],
      items: [refusal(2)],
      providerThread: providerThread("native-b"),
    });
    expect(state.sessionHoldsRefusal).toBe(false);
    // The declined run still stays out of any later handoff.
    expect(state.refusedRunIds.has(RunId.make("run:2"))).toBe(true);
  });

  it("ignores other failures, a subagent's refusal and a thread with no native session", () => {
    const base = {
      history: [run(1, "failed"), run(2, "failed")],
      attempts: [attempt(1, "native-a"), attempt(2, "native-a")],
    };
    expect(
      safeguardRefusalState({
        ...base,
        items: [
          error(1, "api_error", "Claude gave up after repeated API errors."),
          refusal(2, "node:2:subagent"),
        ],
        providerThread: providerThread("native-a"),
      }),
    ).toEqual({ refusedRunIds: new Set(), sessionHoldsRefusal: false });
    expect(
      safeguardRefusalState({ ...base, items: [refusal(1)], providerThread: providerThread(null) })
        .sessionHoldsRefusal,
    ).toBe(false);
  });
});

describe("withoutRefusedRuns", () => {
  it("leaves the declined runs out and keeps everything else in order", () => {
    const items = [
      { id: "a", runId: RunId.make("run:1") },
      { id: "b", runId: RunId.make("run:2") },
      { id: "c", runId: null },
      { id: "d", runId: RunId.make("run:3") },
    ];
    expect(withoutRefusedRuns(items, new Set([RunId.make("run:2")])).map((item) => item.id)).toEqual(
      ["a", "c", "d"],
    );
    expect(withoutRefusedRuns(items, new Set())).toBe(items);
  });
});
