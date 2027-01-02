import * as StudioCapacity from "../studio/Capacity.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as NodeOs from "node:os";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ServerConfig from "../config.ts";
import { fixtureProjectDatabase } from "../project/ProjectWorkspace.testkit.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type { ProviderAdapterV2Shape } from "./ProviderAdapter.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { delegatedTaskProgress } from "./SubagentProjection.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { unfinishedWorkMessageIdFor } from "./unfinishedWorkContinuation.ts";

const layerPlatformTest = Layer.mergeAll(
  Layer.mock(StudioCapacity.Capacity)({ assertNativeStart: () => Effect.void }),
  NodeServices.layer,
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(NodeOs.tmpdir(), {
  prefix: "studio-terminal-reactor-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);
const layerGitWorkflowTest = Layer.mock(GitWorkflow.GitWorkflowService)({
  pruneWorktrees: () => Effect.void,
  createWorktree: () => Effect.succeed({} as never),
});
const layerProjectServiceTest = Layer.mock(ProjectService.ProjectService)({
  getById: () => Effect.succeed(Option.none()),
});

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by lifecycle tests"),
} as ProviderAdapterV2Shape;
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  // No supportedRuntimeModes: every runtime mode runs as stored.
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;
const layerTestProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  {
    getInstance: (instanceId) =>
      Effect.succeed([providerInstance].find((instance) => instanceId === instance.instanceId)),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  },
);

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(fixtureProjectDatabase([ProjectId.make("terminal-reactor-project")])),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(layerPlatformTest),
);

it.effect(
  "a blocked A terminal reaction cannot stop B's persisted queue promotion",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const locks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const a = ThreadId.make("terminal-blocked-A");
        const b = ThreadId.make("terminal-ready-B");
        const now = yield* DateTime.now;
        for (const threadId of [a, b]) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId: ProjectId.make("terminal-reactor-project"),
            createdBy: "user",
            creationSource: "web",
            title: threadId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: NodeOs.tmpdir(),
          });
          for (const ordinal of [0, 1])
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`message:${threadId}:${ordinal}`),
              threadId,
              messageId: MessageId.make(`message:${threadId}:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: `Task ${ordinal}`,
              attachments: [],
              dispatchMode: { type: ordinal === 0 ? "start_immediately" : "queue_after_active" },
            });
        }
        const beforeA = yield* orchestrator.getThreadProjection(a);
        const beforeB = yield* orchestrator.getThreadProjection(b);
        assert.deepEqual(
          beforeB.runs.map((run) => run.status),
          ["starting", "queued"],
        );
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* locks
          .withLock(
            a,
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        const afterSequence = yield* sink.latestSequence();
        const bPromoted = yield* sink.stream({ afterSequence, eventType: "run.updated" }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.threadId === b &&
              stored.event.type === "run.updated" &&
              stored.event.payload.id === beforeB.runs[1]!.id &&
              stored.event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        for (const [threadId, projection] of [
          [a, beforeA],
          [b, beforeB],
        ] as const) {
          const run = projection.runs[0]!;
          yield* sink.write({
            commandId: CommandId.make(`completed:${threadId}`),
            events: [
              {
                id: EventId.make(`completed:${threadId}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", completedAt: now },
              },
            ],
          });
        }
        yield* Fiber.join(bPromoted);
        const waitingA = yield* orchestrator.getThreadProjection(a);
        assert.equal(waitingA.runs[1]!.status, "queued");
        const afterB = yield* orchestrator.getThreadProjection(b);
        assert.deepEqual(
          afterB.runs.map((run) => run.status),
          ["completed", "starting"],
        );
        assert.equal(afterB.runs[1]!.id, beforeB.runs[1]!.id);
        assert.equal(afterB.runs[1]!.providerInstanceId, beforeB.runs[1]!.providerInstanceId);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const checkedAgain = yield* Deferred.make<boolean>();
        const canStartQueuedRun = projections.canStartQueuedRun;
        const spy = vi
          .spyOn(projections, "canStartQueuedRun")
          .mockImplementation((threadId) =>
            canStartQueuedRun(threadId).pipe(
              Effect.tap((eligible) =>
                threadId === b ? Deferred.succeed(checkedAgain, eligible) : Effect.void,
              ),
            ),
          );
        yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
        yield* sink.write({
          commandId: CommandId.make("duplicate-terminal-B"),
          events: [
            {
              id: EventId.make("duplicate-terminal-B"),
              type: "run.updated",
              threadId: b,
              runId: beforeB.runs[0]!.id,
              occurredAt: now,
              payload: { ...beforeB.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        assert.isFalse(yield* Deferred.await(checkedAgain));
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(b)).runs.map((run) => run.id),
          beforeB.runs.map((run) => run.id),
        );
        const aPromoted = yield* sink
          .stream({ afterSequence: yield* sink.latestSequence(), eventType: "run.updated" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.threadId === a &&
                stored.event.type === "run.updated" &&
                stored.event.payload.id === beforeA.runs[1]!.id &&
                stored.event.payload.status === "starting",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(aPromoted);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(a)).runs.map((run) => run.status),
          ["completed", "starting"],
        );
      }),
    ).pipe(Effect.provide(layerTest)),
  3000,
);

it.effect(
  "unfinished-work continuation dispatches a non-monitor work run, reads only the final assistant message, and never supersedes pending message questions in SQL (2143)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("terminal-reactor-project");
        const now = yield* DateTime.now;

        // 1. Thread A: premature-stop admission triggers continuation without monitor notification.
        const worker = ThreadId.make("unfinished-worker-A");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:worker-A"),
          threadId: worker,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Video factory",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: NodeOs.tmpdir(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg:worker-A:1"),
          threadId: worker,
          messageId: MessageId.make("msg:worker-A:1"),
          createdBy: "user",
          creationSource: "web",
          text: "YES!",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const beforeWorker = yield* orchestrator.getThreadProjection(worker);
        const run1 = beforeWorker.runs[0]!;
        const afterSeq = yield* sink.latestSequence();
        const continuationCreated = yield* sink
          .stream({ afterSequence: afterSeq, eventType: "run.created" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.threadId === worker &&
                stored.event.type === "run.created" &&
                stored.event.payload.userMessageId ===
                  MessageId.make(unfinishedWorkMessageIdFor(run1.id)),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* sink.write({
          commandId: CommandId.make("complete:worker-A:1"),
          events: [
            {
              id: EventId.make("item:worker-A:1"),
              type: "turn-item.updated",
              threadId: worker,
              runId: run1.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:worker-A:1"),
                threadId: worker,
                runId: run1.id,
                nodeId: run1.rootNodeId ?? NodeId.make("root:worker-A"),
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                type: "assistant_message",
                messageId: MessageId.make("assistant:worker-A:1"),
                text: "The full six-chapter revision remains unfinished, and publication is on hold. All decisions resolved.",
                streaming: false,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("complete:worker-A:1"),
              type: "run.updated",
              threadId: worker,
              runId: run1.id,
              occurredAt: now,
              payload: { ...run1, status: "completed", completedAt: now },
            },
          ],
        });
        yield* Fiber.join(continuationCreated);
        const afterWorker = yield* orchestrator.getThreadProjection(worker);
        assert.equal(afterWorker.runs.length, 2);
        const run2 = afterWorker.runs[1]!;
        const continuationMessage = afterWorker.messages.find(
          (message) => message.id === MessageId.make(unfinishedWorkMessageIdFor(run1.id)),
        );
        assert.isDefined(continuationMessage);
        // High #1: continuation message must NOT carry a monitor notification, so delegatedTaskProgress
        // treats run 2 as an active work run and selects run 2 as the result once it finishes.
        assert.isUndefined(continuationMessage?.notification);
        assert.equal(delegatedTaskProgress(afterWorker).state, "working");

        const finishedAt = DateTime.add(now, { seconds: 10 });
        yield* sink.write({
          commandId: CommandId.make("complete:worker-A:2"),
          events: [
            {
              id: EventId.make("complete:worker-A:2"),
              type: "run.updated",
              threadId: worker,
              runId: run2.id,
              occurredAt: finishedAt,
              payload: { ...run2, status: "completed", startedAt: now, completedAt: finishedAt },
            },
          ],
        });
        const doneWorker = yield* orchestrator.getThreadProjection(worker);
        const progress = delegatedTaskProgress(doneWorker);
        assert.equal(progress.state, "result_available");
        assert.equal(progress.resultRun?.id, run2.id);

        // 2. Thread B: earlier progress note + final finished reply must NOT auto-continue (High #4).
        const finished = ThreadId.make("finished-worker-B");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:worker-B"),
          threadId: finished,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Progress then done",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: NodeOs.tmpdir(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("msg:worker-B:1"),
          threadId: finished,
          messageId: MessageId.make("msg:worker-B:1"),
          createdBy: "user",
          creationSource: "web",
          text: "Finish the chapters",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const beforeFinished = yield* orchestrator.getThreadProjection(finished);
        const bRun1 = beforeFinished.runs[0]!;
        const checkedWorkerB = yield* Deferred.make<void>();
        const origGetThreadRecords = projections.getThreadRecords;
        const recordsSpy = vi
          .spyOn(projections, "getThreadRecords")
          .mockImplementation((tid, fields, filter) =>
            origGetThreadRecords(tid, fields, filter).pipe(
              Effect.tap(() =>
                tid === finished && filter?.turnItemRunIds !== undefined
                  ? Deferred.succeed(checkedWorkerB, undefined)
                  : Effect.void,
              ),
            ),
          );
        yield* Effect.addFinalizer(() => Effect.sync(() => recordsSpy.mockRestore()));
        yield* sink.write({
          commandId: CommandId.make("complete:worker-B:1"),
          events: [
            {
              id: EventId.make("item:worker-B:1"),
              type: "turn-item.updated",
              threadId: finished,
              runId: bRun1.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:worker-B:1"),
                threadId: finished,
                runId: bRun1.id,
                nodeId: bRun1.rootNodeId ?? NodeId.make("root:worker-B"),
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                type: "assistant_message",
                messageId: MessageId.make("assistant:worker-B:1"),
                text: "The build is not finished yet, checking again.",
                streaming: false,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("item:worker-B:2"),
              type: "turn-item.updated",
              threadId: finished,
              runId: bRun1.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:worker-B:2"),
                threadId: finished,
                runId: bRun1.id,
                nodeId: bRun1.rootNodeId ?? NodeId.make("root:worker-B"),
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                type: "assistant_message",
                messageId: MessageId.make("assistant:worker-B:2"),
                text: "All six chapters are done.",
                streaming: false,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("complete:worker-B:1"),
              type: "run.updated",
              threadId: finished,
              runId: bRun1.id,
              occurredAt: now,
              payload: { ...bRun1, status: "completed", completedAt: now },
            },
          ],
        });
        // Wait deterministically until unfinished-work continuation runs its Pass 2 read for Worker B.
        yield* Deferred.await(checkedWorkerB);
        yield* Effect.yieldNow;
        const afterFinished = yield* orchestrator.getThreadProjection(finished);
        assert.equal(afterFinished.runs.length, 1);

        // 3. AC-02 SQL verification: an unfinished-work continuation run never supersedes a pending
        // message-mode user_input_request in ProjectionStore.getThreadShell.
        const reqId = RuntimeRequestId.make("ask-user:pending-2143");
        const reqNodeId = run1.rootNodeId ?? NodeId.make("node:ask-user:pending-2143");
        yield* sink.write({
          commandId: CommandId.make("record:pending-card:worker-A"),
          events: [
            {
              id: EventId.make("req:worker-A:1"),
              type: "runtime-request.updated",
              threadId: worker,
              runId: run1.id,
              occurredAt: now,
              payload: {
                id: reqId,
                nodeId: reqNodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
          ],
        });
        const shellAfterContinue = yield* projections.getThreadShell(worker);
        assert.equal(shellAfterContinue?.pendingRuntimeRequest?.id, reqId);

        // 4. SQL projection: latestUserAuthoredMessageAt advances on web/Telegram person messages
        // and ignores server automatic continuations (e.g. usage-limit recovery with createdBy: "user").
        const beforeAutoAt = shellAfterContinue?.latestUserAuthoredMessageAt ?? null;
        assert.isNotNull(beforeAutoAt);
        const autoAt = DateTime.add(finishedAt, { seconds: 10 });
        yield* sink.write({
          commandId: CommandId.make("record:auto-recovery:worker-A"),
          events: [
            {
              id: EventId.make("msg:auto-recovery:worker-A"),
              type: "message.updated",
              threadId: worker,
              occurredAt: autoAt,
              payload: {
                id: MessageId.make("limit-resume:worker-A:1"),
                threadId: worker,
                runId: null,
                nodeId: null,
                role: "user",
                text: "Continue where you left off.",
                attachments: [],
                streaming: false,
                createdBy: "user",
                creationSource: "server",
                createdAt: autoAt,
                updatedAt: autoAt,
              },
            },
          ],
        });
        for (const [offset, prefix] of [
          [11, "provider-fallback:run-1"],
          [12, "provider-retry:run-1"],
          [13, "context-retry:run-1"],
        ] as const) {
          const retryAt = DateTime.add(finishedAt, { seconds: offset });
          yield* sink.write({
            commandId: CommandId.make(`record:${prefix}:worker-A`),
            events: [
              {
                id: EventId.make(`msg:${prefix}:worker-A`),
                type: "message.updated",
                threadId: worker,
                occurredAt: retryAt,
                payload: {
                  id: MessageId.make(prefix),
                  threadId: worker,
                  runId: null,
                  nodeId: null,
                  role: "user",
                  text: "Automatic retry.",
                  attachments: [],
                  streaming: false,
                  createdBy: "user",
                  creationSource: "server",
                  createdAt: retryAt,
                  updatedAt: retryAt,
                },
              },
            ],
          });
        }
        const shellAfterAuto = yield* projections.getThreadShell(worker);
        assert.equal(
          DateTime.formatIso(shellAfterAuto!.latestUserAuthoredMessageAt!),
          DateTime.formatIso(beforeAutoAt!),
        );
        const telegramAt = DateTime.add(finishedAt, { seconds: 20 });
        yield* sink.write({
          commandId: CommandId.make("record:telegram-msg:worker-A"),
          events: [
            {
              id: EventId.make("msg:telegram:worker-A"),
              type: "message.updated",
              threadId: worker,
              occurredAt: telegramAt,
              payload: {
                id: MessageId.make("telegram-message:chat-1:42"),
                threadId: worker,
                runId: null,
                nodeId: null,
                role: "user",
                text: "Fix the title first",
                attachments: [],
                streaming: false,
                createdBy: "user",
                creationSource: "server",
                createdAt: telegramAt,
                updatedAt: telegramAt,
              },
            },
          ],
        });
        const shellAfterTelegram = yield* projections.getThreadShell(worker);
        assert.equal(
          DateTime.formatIso(shellAfterTelegram!.latestUserAuthoredMessageAt!),
          DateTime.formatIso(telegramAt),
        );
        const importedAt = DateTime.add(finishedAt, { seconds: 30 });
        yield* sink.write({
          commandId: CommandId.make("record:imported-msg:worker-A"),
          events: [
            {
              id: EventId.make("msg:imported:worker-A"),
              type: "message.updated",
              threadId: worker,
              occurredAt: importedAt,
              payload: {
                id: MessageId.make("imported-user-msg-1"),
                threadId: worker,
                runId: null,
                nodeId: null,
                role: "user",
                text: "Imported person reply",
                attachments: [],
                streaming: false,
                createdBy: "user",
                creationSource: "server",
                createdAt: importedAt,
                updatedAt: importedAt,
              },
            },
          ],
        });
        const shellAfterImported = yield* projections.getThreadShell(worker);
        assert.equal(
          DateTime.formatIso(shellAfterImported!.latestUserAuthoredMessageAt!),
          DateTime.formatIso(importedAt),
        );
      }),
    ).pipe(Effect.provide(layerTest)),
  10000,
);
