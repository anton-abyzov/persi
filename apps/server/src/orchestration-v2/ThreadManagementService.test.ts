import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@specweave-studio/contracts";
import { TRANSPORT_TRUNCATION_MARKER } from "@specweave-studio/shared/toolOutput";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  };

  expect(
    ThreadManagementService.withCreationProvenance(command, {
      createdBy: "user",
      creationSource: "web",
    }),
  ).toMatchObject({
    createdBy: "user",
    creationSource: "web",
  });
});

it("identifies every existing thread that must be hydrated before dispatch", () => {
  const sourceThreadId = ThreadId.make("thread:thread-management:source");
  const targetThreadId = ThreadId.make("thread:thread-management:target");
  const parentThreadId = ThreadId.make("thread:thread-management:parent");

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:thread-management:create"),
      threadId: targetThreadId,
      projectId: ProjectId.make("project:thread-management"),
      title: "Created thread",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    }),
  ).toEqual([]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.archive",
      commandId: CommandId.make("command:thread-management:archive"),
      threadId: targetThreadId,
    }),
  ).toEqual([targetThreadId]);

  // Read-state commands skip transcript hydration entirely: they fire on
  // every activity bump while a thread is open and never touch messages.
  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.visit",
      commandId: CommandId.make("command:thread-management:visit"),
      threadId: targetThreadId,
      visitedAt: "2026-07-30T00:00:00.000Z",
    }),
  ).toEqual([]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.mark-unread",
      commandId: CommandId.make("command:thread-management:mark-unread"),
      threadId: targetThreadId,
    }),
  ).toEqual([]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.fork",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:thread-management:fork"),
      sourceThreadId,
      targetThreadId,
      sourcePoint: {
        type: "run",
        runId: RunId.make("run:thread-management:source"),
      },
    }),
  ).toEqual([sourceThreadId]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.merge_back",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:thread-management:merge"),
      sourceThreadId,
      targetThreadId,
      sourcePoint: {
        type: "run",
        runId: RunId.make("run:thread-management:source"),
      },
    }),
  ).toEqual([sourceThreadId, targetThreadId]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "provider",
      commandId: CommandId.make("command:thread-management:delegate"),
      parentThreadId,
      parentRunId: RunId.make("run:thread-management:parent"),
      parentNodeId: NodeId.make("node:thread-management:parent"),
      task: "Inspect the migration",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
    }),
  ).toEqual([parentThreadId]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "delegated_task.wake-policy",
      commandId: CommandId.make("command:thread-management:wake-policy"),
      parentThreadId,
      taskId: NodeId.make("node:thread-management:delegated"),
      completionWake: "always",
    }),
  ).toEqual([parentThreadId]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.created.record",
      commandId: CommandId.make("command:thread-management:record"),
      parentThreadId,
      parentRunId: RunId.make("run:thread-management:parent"),
      parentNodeId: NodeId.make("node:thread-management:parent"),
      targetThreadId,
      targetRunId: null,
    }),
  ).toEqual([parentThreadId, targetThreadId]);
});

it("derives thread management messages from structural error attributes", () => {
  const projectId = ProjectId.make("project:thread-management:errors");
  const threadId = ThreadId.make("thread:thread-management:errors");
  const runId = RunId.make("run:thread-management:errors");
  const infrastructureCause = new Error("private sqlite detail");

  const runNotFound = new ThreadManagementService.ThreadManagementRunNotFoundError({
    threadId,
    runId,
  });
  expect(runNotFound).toMatchObject({ threadId, runId });
  expect(runNotFound.message).toBe(`Run ${runId} does not belong to thread ${threadId}.`);

  const listFailure = new ThreadManagementService.ThreadManagementProjectThreadsListError({
    projectId,
    cause: infrastructureCause,
  });
  expect(listFailure).toMatchObject({ projectId, cause: infrastructureCause });
  expect(listFailure.message).toBe(`Unable to list threads in project ${projectId}.`);
  expect(listFailure.message).not.toContain(infrastructureCause.message);
});

it.effect("classifies projection infrastructure failures separately from a missing thread", () => {
  const projectId = ProjectId.make("project:thread-management:projection-failure");
  const threadId = ThreadId.make("thread:thread-management:projection-failure");
  const infrastructureCause = new Error("sqlite read failed");
  const projectionError = new Orchestrator.OrchestratorProjectionError({
    threadId,
    cause: infrastructureCause,
  });
  const layerTest = ThreadManagementService.layer.pipe(
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadProjection: () => Effect.fail(projectionError),
      }),
    ),
  );

  return Effect.gen(function* () {
    const service = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(service.getProjectThread({ projectId, threadId }));

    expect(error).toBeInstanceOf(ThreadManagementService.ThreadManagementProjectionLoadError);
    expect(error).toMatchObject({
      projectId,
      threadId,
      cause: projectionError,
    });
    expect(error.message).toBe(`Unable to load thread ${threadId} in project ${projectId}.`);
  }).pipe(Effect.provide(layerTest));
});

it.effect("uses thread-not-found only after a projection loads outside the project", () => {
  const projectId = ProjectId.make("project:thread-management:requested");
  const otherProjectId = ProjectId.make("project:thread-management:other");
  const threadId = ThreadId.make("thread:thread-management:wrong-project");
  const projection = {
    thread: {
      id: threadId,
      projectId: otherProjectId,
      deletedAt: null,
    },
  } as OrchestrationV2ThreadProjection;
  const layerTest = ThreadManagementService.layer.pipe(
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadProjection: () => Effect.succeed(projection),
      }),
    ),
  );

  return Effect.gen(function* () {
    const service = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(service.getProjectThread({ projectId, threadId }));

    expect(error).toBeInstanceOf(ThreadManagementService.ThreadManagementThreadNotFoundError);
    expect(error).toMatchObject({ projectId, threadId });
    expect("cause" in error).toBe(false);
  }).pipe(Effect.provide(layerTest));
});

it.effect("preserves failed legacy materialization when reading checkpoint context", () => {
  const threadId = ThreadId.make("thread:thread-management:checkpoint-import-failure");
  const importError = new LegacyV1ThreadImporter.LegacyV1ThreadImportError({
    threadId,
    operation: "hydrate transcript for",
    cause: new Error("checkpoint import failed"),
  });
  const layerTest = ThreadManagementService.layerWithLegacyImporter.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getCheckpointContext: () =>
            Effect.succeed({ runs: [], checkpointScopes: [], checkpoints: [] }),
        }),
        Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
          ensureTranscript: () => Effect.fail(importError),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const service = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* service.getCheckpointContext(threadId).pipe(Effect.flip);
    expect(error).toBeInstanceOf(Orchestrator.OrchestratorProjectionError);
    expect(error).toMatchObject({ threadId, cause: importError });
  }).pipe(Effect.provide(layerTest));
});

it.effect.each([
  { finalStatus: "completed" as const, timedOut: false },
  { finalStatus: "failed" as const, timedOut: false },
  { finalStatus: "cancelled" as const, timedOut: false },
  { finalStatus: "interrupted" as const, timedOut: false },
  { finalStatus: "rolled_back" as const, timedOut: false },
  { finalStatus: "running" as const, timedOut: true },
  { finalStatus: "missing" as const },
])("waitForThread timeout final read when selected run is $finalStatus", (scenario) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-timeout");
    const threadId = ThreadId.make("thread:thread-management:wait-timeout");
    const runId = RunId.make("run:thread-management:wait-timeout");
    const subscribed = yield* Deferred.make<void>();
    let reads = 0;
    const projection = (status: OrchestrationV2Run["status"] | "missing") =>
      ({
        thread: { id: threadId, projectId, deletedAt: null },
        runs: status === "missing" ? [] : [{ id: runId, status }],
      }) as unknown as OrchestrationV2ThreadProjection;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          // No run update arrives, so the timeout path runs while a final
          // projection read can still observe a terminal run.
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
          getThreadRecords: () =>
            Effect.sync(() => {
              reads += 1;
              return projection(reads === 1 ? "running" : scenario.finalStatus);
            }),
        }),
      ),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 1,
      })
      .pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(subscribed);
    yield* TestClock.adjust(Duration.millis(1));
    const result = yield* Fiber.join(fiber);

    if (scenario.finalStatus === "missing") {
      expect(result._tag).toBe("Failure");
      expect(result).toMatchObject({
        failure: expect.any(ThreadManagementService.ThreadManagementRunNotFoundError),
      });
      expect(result).toMatchObject({
        failure: { threadId, runId },
      });
    } else {
      expect(result._tag).toBe("Success");
      expect(result).toMatchObject({
        success: {
          threadId,
          timedOut: scenario.timedOut,
          run: { id: runId, status: scenario.finalStatus },
        },
      });
    }
  }),
);

it.effect("waitForThread reads the run again only when the run updates", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-event");
    const threadId = ThreadId.make("thread:thread-management:wait-event");
    const runId = RunId.make("run:thread-management:wait-event");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    let status: OrchestrationV2Run["status"] = "running";
    let reads = 0;
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          // Only the run.updated stream carries events in this test.
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(() => {
              reads += 1;
              return {
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [{ id: runId, status }],
              } as unknown as OrchestrationV2ThreadProjection;
            }),
        }),
      ),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    status = "completed";
    yield* Queue.offer(events, stored(1, { type: "run.updated", payload: { id: "other-run" } }));
    yield* Queue.offer(events, stored(2, { type: "run.updated", payload: { id: runId, status } }));
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({ timedOut: false, run: { id: runId, status: "completed" } });
    // The first read plus one for this run's update. The other run caused none.
    expect(reads).toBe(2);
  }),
);

it.effect("getTurnItem forwards a page request and returns the page or the cut fields", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:turn-item");
    const itemId = TurnItemId.make("item:thread-management:turn-item");
    const updatedAt = DateTime.makeUnsafe("2026-10-24T00:00:00.000Z");
    const output = `${"x".repeat(300_000)}tail`;
    const item: OrchestrationV2TurnItem = {
      id: itemId,
      type: "command_execution",
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Run tests",
      input: "pnpm test",
      output,
      startedAt: updatedAt,
      completedAt: updatedAt,
      updatedAt,
    };
    const reads: Array<unknown> = [];
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getTurnItem: (input) =>
            Effect.sync(() => {
              reads.push(input);
              return input.itemId === itemId ? item : null;
            }),
        }),
      ),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );

    const last = yield* service.getTurnItem({ threadId, itemId, field: "output", anchor: "end" });
    expect(last.page).toMatchObject({
      field: "output",
      end: output.length,
      totalLength: output.length,
      nextOffset: null,
      revision: "2026-10-24T00:00:00.000Z",
    });
    expect(last.page?.text.endsWith("tail")).toBe(true);
    expect(last.item).not.toHaveProperty("output");
    expect(last).not.toHaveProperty("truncated");

    const limited = yield* service.getTurnItem({
      threadId,
      itemId,
      field: "output",
      offset: 10,
      limit: 100,
    });
    expect(limited.page).toMatchObject({ offset: 10, end: 110, nextOffset: 110 });

    const bounded = yield* service.getTurnItem({ threadId, itemId });
    expect(bounded).not.toHaveProperty("page");
    expect(bounded.item).toMatchObject({ input: "pnpm test" });
    const boundedOutput = bounded.item?.type === "command_execution" ? bounded.item.output : "";
    expect(boundedOutput?.endsWith(TRANSPORT_TRUNCATION_MARKER)).toBe(true);
    expect(bounded.truncated).toEqual([
      expect.objectContaining({ field: "output", offset: 0, totalLength: output.length }),
    ]);

    const missing = yield* service.getTurnItem({
      threadId,
      itemId: TurnItemId.make("item:thread-management:missing"),
      field: "output",
    });
    expect(missing).toEqual({ item: null });
    // The store reads the item by identity only.
    expect(reads).toEqual([
      { threadId, itemId },
      { threadId, itemId },
      { threadId, itemId },
      { threadId, itemId: TurnItemId.make("item:thread-management:missing") },
    ]);
  }),
);

it.effect("names the sending thread's live run on a message it sends", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:sender-run");
    const threadId = ThreadId.make("thread:thread-management:worker");
    const senderThreadId = ThreadId.make("thread:thread-management:coordinator");
    const idle = ThreadId.make("thread:thread-management:idle");
    const senderRunId = RunId.make("run:thread-management:coordinator");
    const taken: Array<Record<string, unknown>> = [];
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadShell: (id) =>
            Effect.succeed(
              id === senderThreadId
                ? ({ id, activeRunId: senderRunId } as never)
                : id === idle
                  ? ({ id, activeRunId: null } as never)
                  : null,
            ),
          getThreadProjection: (id) =>
            Effect.succeed({
              thread: { id, projectId, deletedAt: null, archivedAt: null },
              runs: [],
              providerTurns: [],
            } as unknown as OrchestrationV2ThreadProjection),
          getThreadRecords: (id: ThreadId) =>
            Effect.succeed({
              thread: { id, projectId, deletedAt: null, archivedAt: null },
              runs: [],
              providerTurns: [],
              messages: [],
              turnItems: [],
            } as never),
          dispatch: (command) =>
            Effect.sync(() => {
              taken.push(command as never);
              return { storedEvents: [] } as never;
            }),
        }),
      ),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const message = (key: string, sender: ThreadId | undefined) =>
      ({
        type: "message.dispatch",
        commandId: CommandId.make(`command:sender-run:${key}`),
        threadId,
        messageId: MessageId.make(`message:sender-run:${key}`),
        ...(sender === undefined ? {} : { senderThreadId: sender }),
        text: "Build the list",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: sender === undefined ? "user" : "agent",
        creationSource: sender === undefined ? "web" : "mcp",
      }) as const;
    yield* service.dispatch(message("launch", senderThreadId));
    yield* service.dispatch(message("person", undefined));
    // A sender with no run going, and one that cannot be read, leave it out.
    yield* service.dispatch(message("idle", idle));
    yield* service.dispatch(message("gone", ThreadId.make("thread:thread-management:gone")));
    // A replayed message keeps its own answer: none is not filled from a run going now.
    yield* service.dispatch({ ...message("replay", senderThreadId), senderRunId: null });
    yield* service
      .sendToThread({
        projectId,
        commandId: CommandId.make("command:sender-run:send"),
        threadId,
        messageId: MessageId.make("message:sender-run:send"),
        senderThreadId,
        text: "One more thing",
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "mcp",
      })
      // The mock keeps no projection to read the accepted message back from.
      .pipe(Effect.exit);
    expect(taken.map((command) => command.senderRunId)).toEqual([
      senderRunId,
      undefined,
      undefined,
      undefined,
      null,
      senderRunId,
    ]);
  }),
);

/** One thread whose requests, cards, run and report the test changes while a wait is open. */
const askWorld = Effect.gen(function* () {
  const projectId = ProjectId.make("project:thread-management:asks");
  const threadId = ThreadId.make("thread:thread-management:asks");
  const runId = RunId.make("run:thread-management:asks");
  const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
  const subscribed = yield* Deferred.make<void>();
  let sequence = 0;
  const world = {
    runs: [{ id: runId, status: "running", rootNodeId: null }] as Array<object>,
    runtimeRequests: [] as Array<object>,
    turnItems: [] as Array<object>,
    reportedBlocker: null as string | null,
    settled: false,
    streamFails: false,
  };
  const at = Effect.map(Clock.currentTimeMillis, DateTime.makeUnsafe);
  const emit = (event: object) =>
    Queue.offer(events, {
      sequence: ++sequence,
      event: { threadId, ...event },
    } as unknown as OrchestrationV2StoredEvent);
  const request = (id: string, kind = "user_input", status = "pending") =>
    Effect.map(at, (createdAt) => ({
      id,
      kind,
      status,
      nodeId: `node:${id}`,
      createdAt,
      resolvedAt: status === "pending" ? null : createdAt,
      responseCapability: { type: "live" },
    }));
  const layerTest = ThreadManagementService.layer.pipe(
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadEventSequence: () => Effect.succeed(0),
        streamStoredEventsFrom: (input) =>
          input?.eventType !== "runtime-request.updated"
            ? Stream.never
            : Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                Stream.drain,
                Stream.concat(
                  world.streamFails
                    ? Stream.fail(
                        new Orchestrator.OrchestratorProjectionError({
                          threadId,
                          cause: "The live event buffer is full.",
                        }),
                      )
                    : Stream.fromQueue(events),
                ),
              ),
        getThreadRecords: () =>
          Effect.sync(
            () =>
              ({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: world.runs,
                nodes: [],
                runtimeRequests: world.runtimeRequests,
                turnItems: world.turnItems,
              }) as unknown as OrchestrationV2ThreadProjection,
          ),
        getThreadShell: () =>
          Effect.sync(
            () =>
              ({
                id: threadId,
                projectId,
                activeRunId: null,
                latestRunId: runId,
                reportedBlocker: world.reportedBlocker,
                settledOverride: world.settled ? "settled" : null,
                lineage: { parentThreadId: null, relationshipToParent: null },
              }) as unknown as OrchestrationV2ThreadShell,
          ),
      }),
    ),
  );
  const service = yield* ThreadManagementService.ThreadManagementService.pipe(
    Effect.provide(layerTest),
  );
  const wait = (knownAskIds?: ReadonlyArray<string>, timeoutMs = 120_000) =>
    service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs,
        ...(knownAskIds === undefined ? {} : { knownAskIds }),
      })
      .pipe(Effect.forkChild);
  return { world, runId, projectId, subscribed, emit, request, wait };
});

const settle = Effect.repeat(Effect.yieldNow, { times: 50 });

it.effect("waitForThread returns for a new ask once it has been open for 5 seconds", () =>
  Effect.gen(function* () {
    const { world, runId, projectId, subscribed, emit, request, wait } = yield* askWorld;
    const fiber = yield* wait([]);
    yield* Deferred.await(subscribed);
    yield* TestClock.adjust("20 seconds");
    world.runtimeRequests = [yield* request("ask-1", "command")];
    yield* emit({ type: "runtime-request.updated", payload: { id: "ask-1" } });
    yield* settle;
    yield* TestClock.adjust("4 seconds");
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(fiber)).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "running" },
      asks: { projectId, requests: [{ id: "ask-1", kind: "command" }], decision: null },
    });
  }),
);

it.effect("waitForThread returns for an ask opened just before the wait, with no later event", () =>
  Effect.gen(function* () {
    const { world, subscribed, request, wait } = yield* askWorld;
    yield* TestClock.adjust("10 seconds");
    world.runtimeRequests = [yield* request("ask-1")];
    yield* TestClock.adjust("2 seconds");
    const fiber = yield* wait([]);
    yield* Deferred.await(subscribed);
    yield* settle;
    yield* TestClock.adjust("2 seconds");
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(fiber)).asks?.requests).toEqual([
      { id: "ask-1", kind: "user_input" },
    ]);
  }),
);

it.effect("waitForThread keeps waiting for an approval answered within 5 seconds", () =>
  Effect.gen(function* () {
    const { world, subscribed, emit, request, wait } = yield* askWorld;
    const fiber = yield* wait([]);
    yield* Deferred.await(subscribed);
    world.runtimeRequests = [yield* request("ask-1", "command")];
    yield* emit({ type: "runtime-request.updated", payload: { id: "ask-1" } });
    yield* settle;
    yield* TestClock.adjust("3 seconds");
    world.runtimeRequests = [yield* request("ask-1", "command", "resolved")];
    yield* emit({ type: "runtime-request.updated", payload: { id: "ask-1" } });
    yield* settle;
    yield* TestClock.adjust("60 seconds");
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("60 seconds");
    expect(yield* Fiber.join(fiber)).toMatchObject({ timedOut: true, asks: { requests: [] } });
  }),
);

it.effect("waitForThread returns at once when a known ask is answered", () =>
  Effect.gen(function* () {
    const { world, subscribed, emit, request, wait } = yield* askWorld;
    world.runtimeRequests = [yield* request("ask-1"), yield* request("ask-2")];
    const fiber = yield* wait(["ask-1", "ask-2"]);
    yield* Deferred.await(subscribed);
    yield* settle;
    yield* TestClock.adjust("30 seconds");
    expect(fiber.pollUnsafe()).toBeUndefined();
    world.runtimeRequests = [
      yield* request("ask-1", "user_input", "resolved"),
      world.runtimeRequests[1]!,
    ];
    yield* emit({ type: "runtime-request.updated", payload: { id: "ask-1" } });
    expect(yield* Fiber.join(fiber)).toMatchObject({
      timedOut: false,
      asks: { requests: [{ id: "ask-2", kind: "user_input" }] },
    });
  }),
);

it.effect("waitForThread reports secret and access cards, and never a tool call", () =>
  Effect.gen(function* () {
    const { world, runId, request, wait } = yield* askWorld;
    const startedAt = DateTime.makeUnsafe(0);
    const card = (id: string, type: string) => ({
      id,
      type,
      runId,
      nodeId: "node:root",
      status: "waiting",
      startedAt,
      updatedAt: startedAt,
    });
    world.turnItems = [card("card-1", "secret_request"), card("card-2", "access_request")];
    world.runtimeRequests = [yield* request("tool-1", "dynamic_tool_call")];
    yield* TestClock.adjust("5 seconds");
    const waited = yield* Fiber.join(yield* wait([]));
    expect(waited.asks?.requests).toEqual([
      { id: "card-1", kind: "user_input" },
      { id: "card-2", kind: "permission" },
    ]);
  }),
);

it.effect("waitForThread carries a finished run's open decision", () =>
  Effect.gen(function* () {
    const { world, runId, projectId, wait } = yield* askWorld;
    world.runs = [{ id: runId, status: "completed", rootNodeId: null }];
    world.reportedBlocker = "Which region should this run in?";
    expect((yield* Fiber.join(yield* wait([]))).asks).toEqual({
      projectId,
      requests: [],
      decision: { text: "Which region should this run in?", runId },
    });
    // Resolved there: a loaded thread would not count it either.
    world.settled = true;
    expect((yield* Fiber.join(yield* wait([]))).asks?.decision).toBeNull();
    world.settled = false;
    world.reportedBlocker = null;
    expect((yield* Fiber.join(yield* wait([]))).asks?.decision).toBeNull();
    // A caller that does not ask for it gets the answer it always got.
    expect(yield* Fiber.join(yield* wait())).not.toHaveProperty("asks");
  }),
);

it.effect("waitForThread hands the wait back when its event stream breaks", () =>
  Effect.gen(function* () {
    const { world, wait } = yield* askWorld;
    world.streamFails = true;
    expect(yield* Fiber.join(yield* wait([]))).toMatchObject({
      timedOut: true,
      run: { status: "running" },
      asks: { requests: [] },
    });
  }),
);
