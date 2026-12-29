/**
 * A Codex MCP tool approval asked as a question is the person's alone
 * (`CardAnswerGate.ts`), so the thread shell says so: a worker's card then
 * reaches the person instead of waiting on a lead that cannot answer it
 * (2026 review round 4).
 */
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@specweave-studio/contracts";
import { delegatedThreadAwaitsPerson } from "@specweave-studio/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  SqlitePersistence.layerMemory,
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");

/** A worker's subagent thread with one open Codex question whose id is `questionId`. */
const askOnSubagent = Effect.fn("askOnSubagent")(function* (suffix: string, questionId: string) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = DateTime.makeUnsafe("2026-12-24T10:00:00.000Z");
  const threadId = ThreadId.make(`thread:${suffix}`);
  const runId = RunId.make(`run:${suffix}`);
  const rootNodeId = NodeId.make(`node:${suffix}:root`);
  const requestId = RuntimeRequestId.make(`request:${suffix}`);
  const nodeId = NodeId.make(`node:${suffix}:question`);
  yield* store.apply({
    id: EventId.make(`event:${suffix}:thread`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "mcp",
      id: threadId,
      projectId: ProjectId.make("project:codex-tool"),
      title: "Lane B review",
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: ThreadId.make("thread:lane-b"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("thread:skills"),
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`event:${suffix}:run`),
    type: "run.created",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    providerInstanceId: modelSelection.instanceId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${suffix}`),
      rootNodeId,
      activeAttemptId: null,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`event:${suffix}:node`),
    type: "node.updated",
    threadId,
    runId,
    nodeId,
    occurredAt: now,
    payload: {
      id: nodeId,
      threadId,
      runId,
      rootNodeId,
      parentNodeId: rootNodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`event:${suffix}:request`),
    type: "runtime-request.updated",
    threadId,
    runId,
    nodeId,
    occurredAt: now,
    payload: {
      id: requestId,
      nodeId,
      providerTurnId: null,
      // As CodexAdapterV2 builds it: the question has its own node and a Codex ref.
      nativeRequestRef: { driver, nativeId: `native:${suffix}`, strength: "strong" },
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: now,
      resolvedAt: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`event:${suffix}:item`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`turn-item:${requestId}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "waiting",
      title: "Approve app tool call?",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId,
      questions: [
        {
          id: questionId,
          header: "Approve app tool call?",
          question: "Allow the docs server to run search?",
          options: [
            { label: "Allow", description: "Run the tool and continue." },
            { label: "Cancel", description: "Cancel this tool call." },
          ],
          multiSelect: false,
          allowCustomAnswer: false,
        },
      ],
    },
  });
  const sqlShell = yield* store.getThreadShell(threadId);
  const memShell = ProjectionStore.threadShellFromProjection(
    yield* store.getThreadProjection(threadId),
  );
  return { requestId, sqlShell, memShell };
});

it.layer(layerTest)("a Codex MCP tool approval question on the thread shell", (it) => {
  it.effect("marks the card person-only in the SQL and in-memory shells, for both ids", () =>
    Effect.gen(function* () {
      for (const [suffix, questionId] of [
        ["codex-tool-call", "mcp_tool_call_approval_call-1"],
        ["codex-tool-grant", "codex-mcp-conversation-grant-7f3a"],
      ] as const) {
        const { requestId, sqlShell, memShell } = yield* askOnSubagent(suffix, questionId);
        assert.equal(sqlShell?.pendingRuntimeRequest?.id, requestId);
        assert.equal(sqlShell?.pendingRuntimeRequest?.personOnly, true);
        assert.equal(memShell.pendingRuntimeRequest?.personOnly, true);
        // So a nested worker's card reaches the person, not its lead.
        assert.isTrue(delegatedThreadAwaitsPerson(sqlShell!));
        assert.isTrue(delegatedThreadAwaitsPerson(memShell));
      }
    }),
  );

  it.effect("leaves an ordinary Codex question unmarked and with the lead, as before", () =>
    Effect.gen(function* () {
      const { sqlShell, memShell } = yield* askOnSubagent("codex-ordinary", "confirm_path");
      assert.equal(sqlShell?.pendingRuntimeRequest?.personOnly, undefined);
      assert.equal(memShell.pendingRuntimeRequest?.personOnly, undefined);
      assert.isFalse(delegatedThreadAwaitsPerson(sqlShell!));
      assert.isFalse(delegatedThreadAwaitsPerson(memShell));
    }),
  );
});
