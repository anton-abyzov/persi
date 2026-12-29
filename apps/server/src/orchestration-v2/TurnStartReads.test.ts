import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  ContextHandoffId,
  ProviderThreadId,
  type OrchestrationV2ContextHandoff,
  PlanId,
  NodeId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  RunId,
  RuntimeRequestId,
  type OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { historicalMessage, selectHistory, renderHistory } from "./ContextHandoffBudget.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { turnHandoffTarget } from "./turnStartHandoffs.ts";

const layerDatabase = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["sqlite", "memory"] as const)(
  "loads startup state without obsolete transcript payloads in %s",
  (storage) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:completion-reads");
      const runId = RunId.make("run:completion-reads");
      const messageId = MessageId.make("message:completion-reads");
      const instanceId = ProviderInstanceId.make("codex");
      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project:completion-reads"),
        title: "Completion controls",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      const providerThreadId = ProviderThreadId.make("target");
      const run: OrchestrationV2Run = {
        id: runId,
        threadId,
        ordinal: 2,
        providerInstanceId: instanceId,
        modelSelection: thread.modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: NodeId.make("startup:root"),
        activeAttemptId: null,
        status: "queued",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const putThread = (value: OrchestrationV2AppThread) =>
        store.apply({
          id: EventId.make(`event:thread:${value.id}`),
          type: "thread.created",
          threadId: value.id,
          occurredAt: now,
          payload: value,
        });
      const putRun = (value: OrchestrationV2Run) =>
        store.apply({
          id: EventId.make(`event:run:${value.id}:${value.status}`),
          type: "run.updated",
          threadId,
          runId: value.id,
          occurredAt: now,
          payload: value,
        });
      yield* putThread(thread);
      yield* putRun(run);
      const scopeId = CheckpointScopeId.make("startup:shared-scope");
      yield* store.apply({
        id: EventId.make("startup:root-event"),
        type: "node.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: run.rootNodeId!,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId: run.rootNodeId!,
          kind: "root_turn",
          status: "pending",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: scopeId,
          startedAt: null,
          completedAt: null,
        },
      });
      yield* store.apply({
        id: EventId.make("startup:scope-event"),
        type: "checkpoint-scope.created",
        threadId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId: RunId.make("run:old"),
          nodeId: NodeId.make("startup:earlier-root"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo/worktree",
          createdAt: now,
        },
      });
      const message = {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user" as const,
        text: "Continue",
        attachments: [],
        streaming: false,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        createdAt: now,
        updatedAt: now,
        delegatedCompletion: { parentRunId: RunId.make("parent-run"), generation: 1, taskIds: [] },
      };
      yield* store.apply({
        id: EventId.make("event:input"),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: message,
      });
      const oldRunId = RunId.make("run:old");
      yield* putRun({ ...run, id: oldRunId, ordinal: 1, status: "completed" });
      const item = {
        id: TurnItemId.make("item:history"),
        threadId,
        runId: oldRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed" as const,
        title: "old command",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "command_execution" as const,
        input: "echo history",
        output: "historical result",
      };
      yield* store.apply({
        id: EventId.make("item-event"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: item,
      });
      const handoff: OrchestrationV2ContextHandoff = {
        id: ContextHandoffId.make("old-handoff"),
        threadId,
        targetRunId: oldRunId,
        fromProviderThreadIds: [providerThreadId],
        toProviderThreadId: providerThreadId,
        coveredRunOrdinals: { from: 1, to: 1 },
        strategy: "full_thread_summary",
        status: "ready",
        summaryMessageId: null,
        summaryText: "old summary",
        history: { messages: [], coverage: "previous", omittedItems: 1, omittedItemIds: [item.id] },
        delivery: {
          nativeThreadId: "old-native",
          status: "inline",
          itemIds: [],
          omittedItemIds: [item.id],
        },
        createdByProviderInstanceId: instanceId,
        createdAt: now,
        updatedAt: now,
      };
      const saveHandoff = (payload: OrchestrationV2ContextHandoff) =>
        store.apply({
          id: EventId.make(`event:${payload.id}`),
          type: "context-handoff.updated",
          threadId,
          runId: payload.targetRunId,
          occurredAt: now,
          payload,
        });
      yield* saveHandoff(handoff);
      const current = { ...handoff, id: ContextHandoffId.make("current"), targetRunId: runId };
      yield* saveHandoff(current);
      const earlierMessage = MessageId.make("retry-source");
      const retry = (status: OrchestrationV2Run["status"], compact: boolean) =>
        turnHandoffTarget(
          {
            runs: [run, { ...run, id: oldRunId, status, userMessageId: earlierMessage }],
            messages: compact
              ? [{ ...message, id: earlierMessage, runId: oldRunId, text: " /COMPACT " }]
              : [],
          },
          runId,
        );
      assert.isTrue(retry("failed", false)(handoff, true));
      assert.isTrue(retry("interrupted", false)(handoff, true));
      assert.isFalse(retry("completed", false)(handoff, false));
      assert.isTrue(retry("completed", true)(handoff, false));
      assert.isFalse(retry("completed", true)(handoff, true));
      assert.isFalse(
        retry("failed", false)(
          { ...handoff, toProviderThreadId: ProviderThreadId.make("other") },
          false,
        ),
      );
      // Ready survives delivery. Old recovery bodies must not ride along on every
      // start or reconnect, but a fresh read must still return the original data.
      const start = yield* store.getTurnStartContext(threadId, runId);
      assert.deepEqual(
        start.contextHandoffs.map((row) => row.id),
        [current.id],
      );
      assert.deepEqual(start.contextHandoffs[0]?.history, current.history);
      const window = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 1 });
      const full = yield* store.getThreadSnapshot(threadId);
      for (const snapshot of [window, full]) {
        assert.deepEqual(
          snapshot.projection.contextHandoffs.map((row) => row.id),
          [handoff.id, current.id],
        );
        for (const row of snapshot.projection.contextHandoffs) {
          assert.isUndefined(row.history);
          assert.isUndefined(row.delivery);
          assert.equal(row.summaryText, "");
        }
      }
      assert.deepEqual(
        (yield* store.getThreadProjection(threadId)).contextHandoffs[0]?.delivery,
        handoff.delivery,
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["contextHandoffs"], {
          contextHandoffIds: (start.otherHandoffs ?? []).map((row) => row.id),
        })).contextHandoffs.map((row) => row.id),
        [handoff.id],
      );
      const driver = ProviderDriverKind.make("codex");
      yield* store.apply({
        id: EventId.make("provider-with-receipts"),
        type: "provider-thread.updated",
        threadId,
        driver,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId: instanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId: "old-native", strength: "strong" },
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 2,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      const resumed = yield* store.getTurnStartContext(threadId, runId);
      assert.deepEqual(resumed.contextHandoffs[0]?.delivery, handoff.delivery);
      assert.deepEqual(
        (yield* store.getTurnStartContext(threadId, runId, { skipHandoffs: true })).contextHandoffs,
        [],
      );
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('obsolete-history', ${threadId}, NULL, NULL, 'assistant', 0,
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            type, status, ordinal, updated_at, payload_json)
          VALUES ('obsolete-tool', ${threadId}, ${oldRunId}, NULL, NULL, NULL,
            'tool_call', 'completed', 2, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
        assert.equal((yield* Effect.exit(store.getThreadProjection(threadId)))._tag, "Failure");
      }
      const selected = yield* store.getThreadRecords(threadId, ["runs", "messages"], {
        runIds: [runId],
        messageIds: [messageId],
      });
      assert.deepEqual(Object.keys(selected).sort(), ["messages", "runs", "thread"]);
      assert.deepEqual(
        selected.runs.map((r) => r.id),
        [runId],
      );
      assert.deepEqual(
        selected.messages.map((m) => m.id),
        [messageId],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["messages"], { messageIds: [] })).messages,
        [],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["command_execution"],
          turnItemRunId: oldRunId,
        })).turnItems,
        [item],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["command_execution"],
          turnItemRunId: runId,
        })).turnItems,
        [],
      );
      assert.equal(yield* store.getNextTurnItemOrdinal(threadId), storage === "sqlite" ? 3 : 2);
      assert.equal(yield* store.getMessageCount(threadId), storage === "sqlite" ? 2 : 1);
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["messages"], {
          messageRunIds: [runId],
        })).messages.map((message) => message.id),
        [messageId],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["messages"], { messageRunIds: [] })).messages,
        [],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["command_execution"],
          turnItemRunIds: [oldRunId],
        })).turnItems,
        [item],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], { turnItemRunIds: [] })).turnItems,
        [],
      );
      assert.deepEqual(yield* store.getThreadAttachmentIds(threadId), []);
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_object('text', ${"x".repeat(512_000)}, 'attachments', json_array(json_object('id', 'attachment:old'))) WHERE message_id = 'obsolete-history'`;
        assert.deepEqual(yield* store.getThreadAttachmentIds(threadId), ["attachment:old"]);
      }
      const page = yield* store.getTimelinePage(threadId, { view: "activity", limit: 1 });
      assert.deepEqual(
        page.items.map((row) => row.item),
        [item],
      );
      assert.equal(page.hasMore, storage === "sqlite");
      assert.equal(page.totalItems, storage === "sqlite" ? 2 : 1);
      assert.deepEqual(
        (yield* store.getTimelinePage(threadId, { view: "messages", limit: 1 })).items,
        [],
      );
      const context = yield* store.getTurnStartContext(threadId, runId);
      assert.equal(context.thread.id, threadId);
      assert.deepEqual(
        context.checkpointScopes.map((scope) => scope.id),
        [scopeId],
      );
      assert.equal(context.messages.find((m) => m.id === messageId)?.text, "Continue");
      assert.isTrue(context.hasConversation);
      assert.deepEqual(context.turnItems, []);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId), [item]);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, [oldRunId]), [item]);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, [runId]), []);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, []), []);
      // Pairing depends on IDs, not payload decoding or item status.
      const resultId = TurnItemId.make("interrupt-result");
      assert.isTrue(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));
      assert.isFalse(yield* store.hasUnpairedRunInterruptRequest(threadId, resultId, item.id));
      assert.isFalse(
        yield* store.hasUnpairedRunInterruptRequest(
          ThreadId.make("other-thread"),
          item.id,
          resultId,
        ),
      );
      yield* store.apply({
        id: EventId.make("interrupt-result-event"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: { ...item, id: resultId },
      });
      assert.isFalse(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        const original = yield* sql<{ payload_json: string }>`SELECT payload_json
          FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${item.id}`;
        yield* sql`UPDATE orchestration_v2_projection_turn_items
          SET payload_json = 'invalid JSON' WHERE turn_item_id = ${item.id}`;
        assert.isTrue(
          yield* store.hasUnpairedRunInterruptRequest(
            threadId,
            item.id,
            TurnItemId.make("absent-result"),
          ),
        );
        yield* sql`UPDATE orchestration_v2_projection_turn_items
          SET payload_json = ${original[0]!.payload_json} WHERE turn_item_id = ${item.id}`;
      }
      for (const text of ["/compact", " \t/COMPACT\n", "\u00a0/compact\u3000"]) {
        yield* store.apply({
          id: EventId.make("compact-input"),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...message, text },
        });
        assert.isFalse((yield* store.getTurnStartContext(threadId, runId)).hasConversation);
      }
      const marker = {
        ...message,
        id: MessageId.make("old-compact"),
        runId: oldRunId,
        text: "\t/COMPACT\n",
      };
      yield* store.apply({
        id: EventId.make("old-compact-input"),
        type: "message.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: marker,
      });
      assert.include(
        (yield* store.getTurnStartContext(threadId, runId)).messages.map((m) => m.id),
        marker.id,
      );
      // Exercise the production SQL read as well as the in-memory implementation:
      // prose alone cannot identify a worker after switching providers.
      const workerId = ThreadId.make("worker:migration");
      const lifecycleBase = {
        id: item.id,
        threadId,
        runId: oldRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 10,
        status: "completed" as const,
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      const lifecycle: OrchestrationV2TurnItem[] = [
        {
          ...lifecycleBase,
          id: TurnItemId.make("launch"),
          ordinal: 10,
          type: "thread_created",
          targetThreadId: workerId,
          targetRunId: null,
          targetProviderInstanceId: instanceId,
          targetModel: "test",
        },
        {
          ...lifecycleBase,
          id: TurnItemId.make("worker"),
          ordinal: 11,
          type: "subagent",
          subagentId: NodeId.make("child:migration"),
          origin: "app_owned",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          childThreadId: workerId,
          prompt: "Migrate",
          result: null,
          status: "running",
        },
        {
          ...lifecycleBase,
          id: TurnItemId.make("tool-receipt"),
          ordinal: 12,
          type: "dynamic_tool",
          toolName: "delegate_task",
          input: { command: "do not replay", data: "x".repeat(64_000) },
          output: { privatePayload: "do not inject raw output", data: "y".repeat(256_000) },
        },
        {
          ...lifecycleBase,
          id: TurnItemId.make("question"),
          ordinal: 13,
          type: "user_input_request",
          requestId: RuntimeRequestId.make("target-question"),
          questions: [
            { id: "target", header: "Target", question: "Which deployment target?", options: [] },
          ],
        },
        {
          ...lifecycleBase,
          id: TurnItemId.make("open-steps"),
          ordinal: 14,
          type: "todo_list",
          planId: PlanId.make("migration-steps"),
          steps: [{ id: "check", text: "Check the deployment target", status: "pending" }],
        },
      ];
      for (const entry of lifecycle) {
        yield* store.apply({
          id: EventId.make(`event:${entry.id}`),
          type: "turn-item.updated",
          threadId,
          runId: oldRunId,
          occurredAt: now,
          payload: entry,
        });
      }
      const history = yield* store.getTurnStartHistory(threadId, [oldRunId]);
      const expected = lifecycle.map((entry) =>
        entry.type === "dynamic_tool" ? { ...entry, input: null, output: null } : entry,
      );
      for (const entries of [history, yield* store.getTurnStartHistory(threadId)]) {
        const receipts = entries.filter((entry) => lifecycle.some((row) => row.id === entry.id));
        assert.isBelow(JSON.stringify(receipts).length, 16_000);
        assert.deepEqual(receipts, expected);
        assert.deepEqual(receipts.map(historicalMessage), lifecycle.map(historicalMessage));
      }
      // The narrow startup view never changes a receipt retrieved by ID or type.
      const canonical = yield* store.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["dynamic_tool"],
      });
      assert.deepEqual(canonical.turnItems, lifecycle.filter((row) => row.type === "dynamic_tool"));
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, [runId]), []);
      const selectedHistory = selectHistory({
        messages: history.flatMap((entry) => {
          const message = historicalMessage(entry);
          return message === null ? [] : [message];
        }),
        coverage: "Provider switch fixture",
        budget: 16_000,
      });
      const replay = renderHistory(selectedHistory.messages, selectedHistory.context);
      assert.include(replay, workerId);
      assert.include(replay, "recorded status running");
      assert.include(replay, "Which deployment target?");
      assert.include(replay, "tool-receipt");
      assert.notInclude(replay, "do not replay");
      assert.notInclude(replay, "do not inject raw output");
      assert.include(replay, "Counts cover eligible records only");
      // The launch is collapsed into the newer child-state reference, and
      // remains explicitly accounted for rather than silently disappearing.
      assert.equal(selectedHistory.omittedItems, 1);
      assert.deepEqual(selectedHistory.omittedItemIds, [TurnItemId.make("launch")]);
      const other = ThreadId.make("other");
      yield* putThread({ ...thread, id: other });
      assert.deepEqual((yield* store.getTurnStartContext(other, runId)).messages, []);
      assert.deepEqual(yield* store.getTurnStartHistory(other, [oldRunId]), []);
      assert.isFalse((yield* store.getTurnStartContext(other, runId)).hasConversation);
      assert.instanceOf(
        yield* store.getTurnStartContext(ThreadId.make("missing"), runId).pipe(Effect.flip),
        ProjectionStore.ProjectionStoreThreadNotFoundError,
      );
    }).pipe(
      Effect.provide(
        storage === "sqlite"
          ? layerDatabase
          : Layer.merge(SqlitePersistence.layerMemory, ProjectionStore.layerMemory),
      ),
    ),
);
