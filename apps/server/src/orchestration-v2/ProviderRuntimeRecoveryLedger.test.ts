// @effect-diagnostics nodeBuiltinImport:off - live OS process crash-repro harness uses Node child_process/fs/path.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { assert, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderProcessLedger from "../process/ProviderProcessLedger.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claude");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claude-default");
const CODEX_INSTANCE = ProviderInstanceId.make("codex-shared");
const PROJECT_ID = ProjectId.make("project-recovery-ledger");

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43199),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-recovery-ledger")),
  getDescriptor: Effect.die("unused"),
});

const makeMcpRegistryLayer = () =>
  Layer.effect(McpSessionRegistry.McpSessionRegistry, McpSessionRegistry.__testing.make()).pipe(
    Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
    Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
    Layer.provide(NodeServices.layer),
  );

const makeRunningProjection = (input: {
  readonly threadId: ThreadId;
  readonly providerInstanceId?: ProviderInstanceId;
}): OrchestrationV2ThreadProjection => {
  const providerInstanceId = input.providerInstanceId ?? CLAUDE_INSTANCE;
  const providerThreadId = ProviderThreadId.make(`provider_thread:${input.threadId}`);
  const providerSessionId = ProviderSessionId.make(`provider_session:${input.threadId}`);
  const runId = RunId.make(`run:${input.threadId}`);
  const attemptId = RunAttemptId.make(`attempt:${input.threadId}`);
  return {
    thread: {
      id: input.threadId,
      projectId: PROJECT_ID,
      providerInstanceId,
      archivedAt: null,
      deletedAt: null,
      modelSelection: {
        provider: "claudeAgent",
        instanceId: providerInstanceId,
        model: "claude-sonnet-4-6",
      },
    },
    runtimeRequests: [],
    providerSessions: [
      {
        id: providerSessionId,
        driver: CLAUDE_DRIVER,
        providerInstanceId,
        status: "ready",
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        appThreadId: input.threadId,
        driver: CLAUDE_DRIVER,
        providerInstanceId,
        providerSessionId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: CLAUDE_DRIVER,
          nativeId: `native:${input.threadId}`,
          strength: "strong",
        },
        status: "active",
        pendingBackgroundTasks: [],
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make(`turn:${input.threadId}`),
        providerThreadId,
        runAttemptId: attemptId,
        status: "running",
      },
    ],
    runs: [
      {
        id: runId,
        ordinal: 1,
        status: "running",
        activeAttemptId: attemptId,
        providerThreadId,
        providerInstanceId,
        triggerMessageId: MessageId.make(`msg:${input.threadId}`),
        createdAt: DateTime.makeUnsafe("2026-12-27T23:46:30.000Z"),
      },
    ],
    attempts: [],
    nodes: [{ id: NodeId.make(`node:${input.threadId}`), runId, status: "running", kind: "turn" }],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
};

const extractBearerToken = (issued: McpSessionRegistry.McpIssuedCredential): string =>
  issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

it.effect(
  "reaps prior provider processes before reading projections and permanently retires crashed threads' MCP tokens",
  () => {
    const threadId = ThreadId.make("thread-crash-mcp-retire");
    const order: Array<string> = [];
    const projection = makeRunningProjection({ threadId });
    const mcpLayer = makeMcpRegistryLayer();

    const ledgerMock: ProviderProcessLedger.ProviderProcessLedgerShape = {
      track: () =>
        Effect.succeed({
          updateDescendants: () => Effect.void,
          refreshDescendants: () => Effect.void,
          forgetIfStopped: Effect.void,
        }),
      readProcessTable: Effect.succeed(undefined),
      reapBeforeRecovery: (input) =>
        Effect.sync(() => {
          order.push(`reap:${input.recoveringThreadIds.join(",")}`);
          return {
            inspectedEntries: 1,
            clearedEntries: 1,
            skippedLiveOwnerEntries: 0,
            stoppedPids: [91001],
            stoppedThreadIds: [threadId],
            blocked: [],
            isBlocked: () => false,
            blockedReasonFor: () => undefined,
          };
        }),
      isThreadBlocked: () => false,
      ensureClearedForThread: () => Effect.succeed({ cleared: true }),
    };

    const layer = Layer.mergeAll(
      mcpLayer,
      ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })),
        Layer.provide(Layer.succeed(ProviderProcessLedger.ProviderProcessLedger, ledgerMock)),
        Layer.provide(mcpLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([threadId]),
              getRuntimeRecoveryProjection: (id) => {
                order.push(`projection:${id}`);
                return Effect.succeed(projection);
              },
            }),
            Layer.mock(EventSink.EventSinkV2)({
              commitCommand: () =>
                Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never),
            }),
            IdAllocator.layer,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
              runRecoveryOnce: Effect.succeed(false),
            }),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              listByCommandId: () => Effect.succeed([]),
              cancelUnsettled: () => Effect.succeed([]),
              signalCancellations: () => Effect.void,
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

      const preCrashIssued = yield* mcpRegistry.issue({
        threadId,
        providerInstanceId: CLAUDE_INSTANCE,
      });
      const oldToken = extractBearerToken(preCrashIssued);
      assert.isDefined(yield* mcpRegistry.resolve(oldToken));

      yield* recovery.reconcile("startup");

      assert.deepEqual(order, [`reap:${threadId}`, `projection:${threadId}`]);
      assert.isUndefined(yield* mcpRegistry.resolve(oldToken));

      // Opening a replacement run must mint a distinct token and never revive the old one.
      const replacementIssued = yield* mcpRegistry.issue({
        threadId,
        providerInstanceId: CLAUDE_INSTANCE,
      });
      const newToken = extractBearerToken(replacementIssued);
      assert.notEqual(newToken, oldToken);
      assert.isDefined(yield* mcpRegistry.resolve(newToken));
      assert.isUndefined(yield* mcpRegistry.resolve(oldToken));
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "retires MCP tokens for stopped ledger survivors even when no thread needs run reconciliation",
  () => {
    const survivorThreadId = ThreadId.make("thread-case1-restart-survivor");
    const mcpLayer = makeMcpRegistryLayer();
    const ledgerMock: ProviderProcessLedger.ProviderProcessLedgerShape = {
      track: () =>
        Effect.succeed({
          updateDescendants: () => Effect.void,
          refreshDescendants: () => Effect.void,
          forgetIfStopped: Effect.void,
        }),
      readProcessTable: Effect.succeed(undefined),
      reapBeforeRecovery: () =>
        Effect.succeed({
          inspectedEntries: 1,
          clearedEntries: 1,
          skippedLiveOwnerEntries: 0,
          stoppedPids: [92002],
          stoppedThreadIds: [survivorThreadId],
          blocked: [],
          isBlocked: () => false,
          blockedReasonFor: () => undefined,
        }),
      isThreadBlocked: () => false,
      ensureClearedForThread: () => Effect.succeed({ cleared: true }),
    };

    const layer = Layer.mergeAll(
      mcpLayer,
      ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.succeed(ProviderProcessLedger.ProviderProcessLedger, ledgerMock)),
        Layer.provide(mcpLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(EventSink.EventSinkV2)({}),
            IdAllocator.layer,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
              runRecoveryOnce: Effect.succeed(false),
            }),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

      const oldToken = extractBearerToken(
        yield* mcpRegistry.issue({
          threadId: survivorThreadId,
          providerInstanceId: CLAUDE_INSTANCE,
        }),
      );
      yield* recovery.reconcile("startup");

      assert.isUndefined(yield* mcpRegistry.resolve(oldToken));
      const newToken = extractBearerToken(
        yield* mcpRegistry.issue({
          threadId: survivorThreadId,
          providerInstanceId: CLAUDE_INSTANCE,
        }),
      );
      assert.notEqual(newToken, oldToken);
      assert.isUndefined(yield* mcpRegistry.resolve(oldToken));
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "does not call reapBeforeRecovery on shutdown or rotate MCP tokens on a clean update restart",
  () => {
    const threadId = ThreadId.make("thread-clean-restart");
    const mcpLayer = makeMcpRegistryLayer();
    const reapSpy = vi.fn(() =>
      Effect.succeed({
        inspectedEntries: 0,
        clearedEntries: 0,
        skippedLiveOwnerEntries: 0,
        stoppedPids: [],
        stoppedThreadIds: [],
        blocked: [],
        isBlocked: () => false,
        blockedReasonFor: () => undefined,
      }),
    );

    const layer = Layer.mergeAll(
      mcpLayer,
      ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.succeed(ProviderProcessLedger.ProviderProcessLedger, {
            track: () =>
              Effect.succeed({
                updateDescendants: () => Effect.void,
                refreshDescendants: () => Effect.void,
                forgetIfStopped: Effect.void,
              }),
            readProcessTable: Effect.succeed(undefined),
            reapBeforeRecovery: reapSpy,
            isThreadBlocked: () => false,
            ensureClearedForThread: () => Effect.succeed({ cleared: true }),
          }),
        ),
        Layer.provide(mcpLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(EventSink.EventSinkV2)({}),
            IdAllocator.layer,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
              runRecoveryOnce: Effect.succeed(false),
            }),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

      const token = extractBearerToken(
        yield* mcpRegistry.issue({
          threadId,
          providerInstanceId: CLAUDE_INSTANCE,
        }),
      );

      yield* recovery.reconcile("shutdown");
      assert.equal(reapSpy.mock.calls.length, 0);
      assert.isDefined(yield* mcpRegistry.resolve(token));

      yield* recovery.reconcile("startup");
      assert.equal(reapSpy.mock.calls.length, 1);
      assert.isDefined(yield* mcpRegistry.resolve(token));
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "withholds auto-resume, cancels unsettled resume effects, and skips update continuations for blocked survivors",
  () => {
    const blockedThreadId = ThreadId.make("thread-blocked-direct");
    const sharedBlockedThreadId = ThreadId.make("thread-blocked-shared");
    const idleBlockedThreadId = ThreadId.make("thread-blocked-idle");
    const committedInputs: Array<Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0]> =
      [];
    const writeWithEffectsSpy = vi.fn(() => Effect.succeed(undefined as never));
    const cancelUnsettledCalls: Array<
      Parameters<EffectOutbox.EffectOutboxV2["Service"]["cancelUnsettled"]>[0]
    > = [];
    const signalledCancellations: Array<ReadonlyArray<string>> = [];

    const blockedDirect: ProviderProcessLedger.BlockedProviderProcess = {
      entryId: "entry-direct",
      rootPid: 88101,
      survivingPids: [88101],
      threadId: blockedThreadId,
      shared: false,
      providerInstanceId: CLAUDE_INSTANCE,
      reason: "Prior provider process(es) 88101 did not exit after stop escalation.",
    };
    const blockedShared: ProviderProcessLedger.BlockedProviderProcess = {
      entryId: "entry-shared",
      rootPid: 88102,
      survivingPids: [88102],
      shared: true,
      providerInstanceId: CODEX_INSTANCE,
      reason: "Prior provider process(es) 88102 did not exit after stop escalation.",
    };
    const blockedIdle: ProviderProcessLedger.BlockedProviderProcess = {
      entryId: "entry-idle",
      rootPid: 88103,
      survivingPids: [88103],
      threadId: idleBlockedThreadId,
      shared: false,
      providerInstanceId: CLAUDE_INSTANCE,
      reason: "Prior provider process(es) 88103 did not exit after stop escalation.",
    };
    const blockedList = [blockedDirect, blockedShared, blockedIdle];
    const blockedReasonFor = (threadId: string, providerInstanceId?: string) => {
      if (threadId === blockedThreadId) return blockedDirect.reason;
      if (threadId === idleBlockedThreadId) return blockedIdle.reason;
      if (providerInstanceId === CODEX_INSTANCE) return blockedShared.reason;
      return undefined;
    };

    const ledgerMock: ProviderProcessLedger.ProviderProcessLedgerShape = {
      track: () =>
        Effect.succeed({
          updateDescendants: () => Effect.void,
          refreshDescendants: () => Effect.void,
          forgetIfStopped: Effect.void,
        }),
      readProcessTable: Effect.succeed(undefined),
      reapBeforeRecovery: () =>
        Effect.succeed({
          inspectedEntries: 3,
          clearedEntries: 0,
          skippedLiveOwnerEntries: 0,
          stoppedPids: [88101, 88102, 88103],
          stoppedThreadIds: [blockedThreadId, idleBlockedThreadId],
          blocked: blockedList,
          isBlocked: (t, p) => blockedReasonFor(t, p) !== undefined,
          blockedReasonFor,
        }),
      isThreadBlocked: (t, p) => blockedReasonFor(t, p) !== undefined,
      ensureClearedForThread: ({ threadId, providerInstanceId }) => {
        const reason = blockedReasonFor(threadId, providerInstanceId);
        return Effect.succeed(
          reason === undefined
            ? { cleared: true }
            : { cleared: false, reason, survivingPids: [88101] },
        );
      },
    };

    const directProjection = makeRunningProjection({
      threadId: blockedThreadId,
      providerInstanceId: CLAUDE_INSTANCE,
    });
    const sharedProjection = makeRunningProjection({
      threadId: sharedBlockedThreadId,
      providerInstanceId: CODEX_INSTANCE,
    });

    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })),
      Layer.provide(Layer.succeed(ProviderProcessLedger.ProviderProcessLedger, ledgerMock)),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: (kind) =>
              Effect.succeed(
                kind === "update-interrupted"
                  ? [blockedThreadId]
                  : kind === "update-requeue"
                    ? [sharedBlockedThreadId]
                    : [blockedThreadId, sharedBlockedThreadId],
              ),
            getRuntimeRecoveryProjection: (threadId) =>
              Effect.succeed(threadId === blockedThreadId ? directProjection : sharedProjection),
            getThreadRecords: (threadId) =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  projectId: PROJECT_ID,
                },
                runs: [
                  {
                    id: RunId.make(`run:update:${threadId}`),
                    status: "interrupted",
                    providerInstanceId:
                      threadId === blockedThreadId ? CLAUDE_INSTANCE : CODEX_INSTANCE,
                  },
                ],
              } as never),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInputs.push(input);
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
            writeWithEffects: writeWithEffectsSpy,
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            cancelUnsettled: (input) => {
              cancelUnsettledCalls.push(input);
              return Effect.succeed(["effect-cancelled-idle"] as never);
            },
            signalCancellations: (ids) => {
              signalledCancellations.push(ids);
              return Effect.void;
            },
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const summary = yield* recovery.reconcile("startup");

      assert.equal(committedInputs.length, 2);
      for (const committed of committedInputs) {
        assert.isFalse(
          committed.effects?.some(
            (effect) =>
              effect.request.type === "provider-runtime.continue" ||
              effect.request.type === "provider-runtime.resume-queue",
          ) ?? false,
        );
        assert.include(
          committed.cancelUnsettledEffects?.effectTypes ?? [],
          "provider-runtime.continue",
        );
        assert.include(
          committed.cancelUnsettledEffects?.effectTypes ?? [],
          "provider-runtime.resume-queue",
        );
      }

      assert.equal(cancelUnsettledCalls.length, 1);
      assert.equal(cancelUnsettledCalls[0]?.threadId, idleBlockedThreadId);
      assert.deepEqual(cancelUnsettledCalls[0]?.effectTypes, [
        "provider-runtime.continue",
        "provider-runtime.resume-queue",
      ]);
      assert.deepEqual(signalledCancellations, [["effect-cancelled-idle"]]);
      assert.equal(summary.retiredEffects, 1);

      yield* recovery.resumeAfterUpdate;
      assert.equal(writeWithEffectsSpy.mock.calls.length, 0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "ProviderSessionManager.open fails closed when ProviderProcessLedger reports an unconfirmed survivor",
  () => {
    const threadId = ThreadId.make("thread-open-blocked");
    const providerSessionId = ProviderSessionId.make("session-open-blocked");
    const modelSelection: ModelSelection = {
      instanceId: CLAUDE_INSTANCE,
      model: "claude-sonnet-4-6",
    };

    let blocked = true;
    const adapterGetSpy = vi.fn(() => Effect.die("adapter must not be called while blocked"));
    const mcpIssueSpy = vi.fn(() => Effect.die("mcp credential must not be issued while blocked"));

    const layerTestDatabase = SqlitePersistence.layerMemory;
    const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
      Layer.provide(layerTestDatabase),
    );
    const layerTestEventSink = EventSink.layer.pipe(
      Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
    );
    const layerProviderEventIngestor = ProviderEventIngestor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerTestEventSink,
          IdAllocator.layer,
          layerTestStores,
          ThreadCommandExecutor.layer,
        ),
      ),
    );

    const ledgerMock: ProviderProcessLedger.ProviderProcessLedgerShape = {
      track: () =>
        Effect.succeed({
          updateDescendants: () => Effect.void,
          refreshDescendants: () => Effect.void,
          forgetIfStopped: Effect.void,
        }),
      readProcessTable: Effect.succeed(undefined),
      reapBeforeRecovery: () =>
        Effect.succeed({
          inspectedEntries: 0,
          clearedEntries: 0,
          skippedLiveOwnerEntries: 0,
          stoppedPids: [],
          stoppedThreadIds: [],
          blocked: [],
          isBlocked: () => false,
          blockedReasonFor: () => undefined,
        }),
      isThreadBlocked: () => blocked,
      ensureClearedForThread: () =>
        Effect.succeed(
          blocked
            ? {
                cleared: false,
                reason: "Prior provider process(es) 77421 did not exit after stop escalation.",
                survivingPids: [77421],
              }
            : { cleared: true },
        ),
    };

    const layer = ProviderSessionManager.layerWithOptions({}).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProviderProcessLedger.ProviderProcessLedger, ledgerMock),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            get: adapterGetSpy,
          }),
          layerTestEventSink,
          IdAllocator.layer,
          layerProviderEventIngestor,
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            issue: mcpIssueSpy,
          }),
          layerTestStores,
          NodeServices.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const blockedExit = yield* Effect.exit(
        manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: {
            cwd: "/tmp",
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        }),
      );
      assert.isTrue(Exit.isFailure(blockedExit));
      if (Exit.isFailure(blockedExit)) {
        const failure = blockedExit.cause.reasons.find((reason) => reason._tag === "Fail");
        assert.isDefined(failure);
        assert.equal(
          (failure as { readonly error: { readonly _tag?: string } }).error._tag,
          "ProviderSessionOpenError",
        );
        assert.include(
          String((failure as { readonly error: { readonly cause?: unknown } }).error.cause),
          "77421",
        );
      }
      assert.equal(adapterGetSpy.mock.calls.length, 0);
      assert.equal(mcpIssueSpy.mock.calls.length, 0);

      // Once cleared, open proceeds past the ledger check and reaches the adapter lookup.
      blocked = false;
      const clearedExit = yield* Effect.exit(
        manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: {
            cwd: "/tmp",
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        }),
      );
      assert.isTrue(Exit.isFailure(clearedExit));
      assert.equal(adapterGetSpy.mock.calls.length, 1);
    }).pipe(Effect.provide(layer));
  },
);

const isPosix = HostProcessPlatform.defaultValue() !== "win32";

const waitForFileJson = async <T>(filePath: string, timeoutMs = 4_000): Promise<T> =>
  vi.waitFor(() => JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as T, {
    timeout: timeoutMs,
    interval: 25,
  });

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const killQuietly = (pid: number): void => {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ignore
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore
  }
};

it.effect(
  "preserves MCP bearer tokens on a clean update restart when no dead-owner process or live runtime survived",
  () => {
    const cleanThreadId = ThreadId.make("thread-clean-update-restart");
    const baseProjection = makeRunningProjection({ threadId: cleanThreadId });
    const cleanProjection: ProjectionStore.ProjectionRuntimeRecoveryState = {
      ...baseProjection,
      runs: baseProjection.runs.map((run) => ({ ...run, status: "interrupted" as const })),
      providerSessions: baseProjection.providerSessions.map((session) => ({
        ...session,
        status: "stopped" as const,
      })),
    };
    const mcpLayer = makeMcpRegistryLayer();
    const ledgerMock: ProviderProcessLedger.ProviderProcessLedgerShape = {
      track: () =>
        Effect.succeed({
          updateDescendants: () => Effect.void,
          refreshDescendants: () => Effect.void,
          forgetIfStopped: Effect.void,
        }),
      readProcessTable: Effect.succeed(undefined),
      reapBeforeRecovery: () =>
        Effect.succeed({
          inspectedEntries: 0,
          clearedEntries: 0,
          skippedLiveOwnerEntries: 0,
          stoppedPids: [],
          stoppedThreadIds: [],
          blocked: [],
          isBlocked: () => false,
          blockedReasonFor: () => undefined,
        }),
      isThreadBlocked: () => false,
      ensureClearedForThread: () => Effect.succeed({ cleared: true }),
    };

    const layer = Layer.mergeAll(
      mcpLayer,
      ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })),
        Layer.provide(Layer.succeed(ProviderProcessLedger.ProviderProcessLedger, ledgerMock)),
        Layer.provide(mcpLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([cleanThreadId]),
              getRuntimeRecoveryProjection: () => Effect.succeed(cleanProjection),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              commitCommand: () =>
                Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never),
            }),
            IdAllocator.layer,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
              runRecoveryOnce: Effect.succeed(false),
            }),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              listByCommandId: () => Effect.succeed([]),
              cancelUnsettled: () => Effect.succeed([]),
              signalCancellations: () => Effect.void,
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

      const existingToken = extractBearerToken(
        yield* mcpRegistry.issue({
          threadId: cleanThreadId,
          providerInstanceId: CLAUDE_INSTANCE,
        }),
      );
      assert.isDefined(yield* mcpRegistry.resolve(existingToken));

      yield* recovery.reconcile("startup");

      // Clean shutdown/update restart with no surviving process must NOT rotate the thread's MCP token.
      assert.isDefined(yield* mcpRegistry.resolve(existingToken));
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "rotates MCP bearer tokens after an abrupt crash even when reapBeforeRecovery reports zero surviving processes",
  () => {
    const crashedThreadId = ThreadId.make("thread-crash-no-survivors");
    const crashedProjection = makeRunningProjection({ threadId: crashedThreadId });
    const mcpLayer = makeMcpRegistryLayer();
    const ledgerMock: ProviderProcessLedger.ProviderProcessLedgerShape = {
      track: () =>
        Effect.succeed({
          updateDescendants: () => Effect.void,
          refreshDescendants: () => Effect.void,
          forgetIfStopped: Effect.void,
        }),
      readProcessTable: Effect.succeed(undefined),
      reapBeforeRecovery: () =>
        Effect.succeed({
          inspectedEntries: 0,
          clearedEntries: 0,
          skippedLiveOwnerEntries: 0,
          stoppedPids: [],
          stoppedThreadIds: [],
          blocked: [],
          isBlocked: () => false,
          blockedReasonFor: () => undefined,
        }),
      isThreadBlocked: () => false,
      ensureClearedForThread: () => Effect.succeed({ cleared: true }),
    };

    const layer = Layer.mergeAll(
      mcpLayer,
      ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })),
        Layer.provide(Layer.succeed(ProviderProcessLedger.ProviderProcessLedger, ledgerMock)),
        Layer.provide(mcpLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([crashedThreadId]),
              getRuntimeRecoveryProjection: () => Effect.succeed(crashedProjection),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              commitCommand: () =>
                Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never),
            }),
            IdAllocator.layer,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
              runRecoveryOnce: Effect.succeed(false),
            }),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              listByCommandId: () => Effect.succeed([]),
              cancelUnsettled: () => Effect.succeed([]),
              signalCancellations: () => Effect.void,
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

      const preCrashToken = extractBearerToken(
        yield* mcpRegistry.issue({
          threadId: crashedThreadId,
          providerInstanceId: CLAUDE_INSTANCE,
        }),
      );
      assert.isDefined(yield* mcpRegistry.resolve(preCrashToken));

      const summary = yield* recovery.reconcile("startup");
      assert.isAbove(summary.terminalizedRuns, 0);
      assert.isUndefined(yield* mcpRegistry.resolve(preCrashToken));
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "preserves MCP bearer tokens on a clean restart when a thread only has a waiting checkpoint-capture run",
  () => {
    const waitingThreadId = ThreadId.make("thread-clean-waiting-checkpoint");
    const baseProjection = makeRunningProjection({ threadId: waitingThreadId });
    const waitingRun = baseProjection.runs[0]!;
    const waitingProjection: ProjectionStore.ProjectionRuntimeRecoveryState = {
      ...baseProjection,
      runs: [{ ...waitingRun, status: "waiting" as const }],
      providerSessions: baseProjection.providerSessions.map((session) => ({
        ...session,
        status: "stopped" as const,
      })),
    };
    const mcpLayer = makeMcpRegistryLayer();
    const ledgerMock: ProviderProcessLedger.ProviderProcessLedgerShape = {
      track: () =>
        Effect.succeed({
          updateDescendants: () => Effect.void,
          refreshDescendants: () => Effect.void,
          forgetIfStopped: Effect.void,
        }),
      readProcessTable: Effect.succeed(undefined),
      reapBeforeRecovery: () =>
        Effect.succeed({
          inspectedEntries: 0,
          clearedEntries: 0,
          skippedLiveOwnerEntries: 0,
          stoppedPids: [],
          stoppedThreadIds: [],
          blocked: [],
          isBlocked: () => false,
          blockedReasonFor: () => undefined,
        }),
      isThreadBlocked: () => false,
      ensureClearedForThread: () => Effect.succeed({ cleared: true }),
    };

    const layer = Layer.mergeAll(
      mcpLayer,
      ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })),
        Layer.provide(Layer.succeed(ProviderProcessLedger.ProviderProcessLedger, ledgerMock)),
        Layer.provide(mcpLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([waitingThreadId]),
              getRuntimeRecoveryProjection: () => Effect.succeed(waitingProjection),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              commitCommand: () =>
                Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never),
            }),
            IdAllocator.layer,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
              runRecoveryOnce: Effect.succeed(false),
            }),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              listByCommandId: () =>
                Effect.succeed([
                  {
                    status: "pending",
                    request: { type: "checkpoint.capture", runId: waitingRun.id },
                  } as never,
                ]),
              cancelUnsettled: () => Effect.succeed([]),
              signalCancellations: () => Effect.void,
              reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

      const existingToken = extractBearerToken(
        yield* mcpRegistry.issue({
          threadId: waitingThreadId,
          providerInstanceId: CLAUDE_INSTANCE,
        }),
      );
      assert.isDefined(yield* mcpRegistry.resolve(existingToken));

      const summary = yield* recovery.reconcile("startup");
      assert.equal(summary.terminalizedRuns, 0);
      assert.equal(summary.stoppedSessions, 0);
      assert.isDefined(yield* mcpRegistry.resolve(existingToken));
    }).pipe(Effect.provide(layer));
  },
);

if (isPosix) {
  it.live(
    "end-to-end crash recovery stops a detached SIGTERM-ignoring provider, halts file writes, retires its MCP token, and resumes cleanly",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-e2e-crash-"));
        const readyFile = NodePath.join(tempDir, "ready.json");
        const heartbeatFile = NodePath.join(tempDir, "shared-note.log");
        const providerScript = NodePath.join(tempDir, "standin-provider.mjs");
        const serverScript = NodePath.join(tempDir, "standin-server.mjs");

        NodeFS.writeFileSync(
          providerScript,
          [
            'import fs from "node:fs";',
            'process.on("SIGTERM", () => {});',
            "const target = process.argv[2];",
            "let tick = 0;",
            'fs.appendFileSync(target, "tick:" + (++tick) + "\\n");',
            'setInterval(() => { fs.appendFileSync(target, "tick:" + (++tick) + "\\n"); }, 40);',
          ].join("\n"),
        );

        NodeFS.writeFileSync(
          serverScript,
          [
            'import cp from "node:child_process";',
            'import fs from "node:fs";',
            "const [providerScriptPath, heartbeatPath, readyPath] = process.argv.slice(2);",
            "const provider = cp.spawn(process.execPath, [providerScriptPath, heartbeatPath], {",
            '  detached: true, stdio: "ignore",',
            "});",
            "provider.unref();",
            "fs.writeFileSync(readyPath, JSON.stringify({ serverPid: process.pid, providerPid: provider.pid }));",
            "setInterval(() => {}, 1000);",
          ].join("\n"),
        );

        let spawned: { serverPid: number; providerPid: number } | undefined;
        try {
          const threadId = ThreadId.make("thread-e2e-crash-case2");
          const fakeServer = NodeChildProcess.spawn(
            process.execPath,
            [serverScript, providerScript, heartbeatFile, readyFile],
            { detached: true, stdio: "ignore" },
          );
          fakeServer.unref();

          spawned = yield* Effect.promise(() =>
            waitForFileJson<{ serverPid: number; providerPid: number }>(readyFile),
          );

          // Wait until the stand-in provider is actively writing to the shared scratch file.
          yield* Effect.promise(() =>
            vi.waitFor(
              () => {
                assert.isTrue(NodeFS.existsSync(heartbeatFile));
                assert.isAtLeast(
                  NodeFS.readFileSync(heartbeatFile, "utf8").trim().split("\n").length,
                  2,
                );
              },
              { timeout: 3_000, interval: 25 },
            ),
          );

          // Record the provider under the stand-in prior server's ledger identity.
          const baseHost = yield* ProviderProcessLedger.makeDefaultHost.pipe(
            Effect.provide(NodeServices.layer),
          );
          const oldServerLedger = yield* ProviderProcessLedger.make({
            stateDir: tempDir,
            host: {
              ...baseHost,
              serverPid: spawned.serverPid,
              ownerId: "owner-e2e-crash",
            },
            options: { graceMs: 150, confirmMs: 1_000, pollIntervalMs: 25 },
          }).pipe(Effect.provide(NodeServices.layer));

          yield* oldServerLedger.track({
            pid: spawned.providerPid,
            threadId,
            providerInstanceId: CLAUDE_INSTANCE,
          });

          // Abruptly kill the stand-in prior server (SIGKILL) — finalizers never run.
          process.kill(spawned.serverPid, "SIGKILL");
          yield* Effect.promise(() =>
            vi.waitFor(
              () => {
                assert.isFalse(pidAlive(spawned!.serverPid));
              },
              { timeout: 2_000, interval: 25 },
            ),
          );

          // Confirm the detached stand-in provider survived parent death and keeps mutating files.
          assert.isTrue(pidAlive(spawned.providerPid));
          const writesBefore = NodeFS.readFileSync(heartbeatFile, "utf8").length;
          yield* Effect.promise(() =>
            vi.waitFor(
              () => {
                assert.isAbove(NodeFS.readFileSync(heartbeatFile, "utf8").length, writesBefore);
              },
              { timeout: 2_000, interval: 25 },
            ),
          );

          // Restarted server boots with real ProviderProcessLedger + real McpSessionRegistry.
          const newServerLedger = yield* ProviderProcessLedger.make({
            stateDir: tempDir,
            host: {
              ...baseHost,
              serverPid: process.pid,
              ownerId: "owner-e2e-crash",
            },
            options: { graceMs: 150, confirmMs: 1_500, pollIntervalMs: 25 },
          }).pipe(Effect.provide(NodeServices.layer));

          let committedInput:
            | Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0]
            | null = null;
          const projection = makeRunningProjection({
            threadId,
            providerInstanceId: CLAUDE_INSTANCE,
          });
          const mcpLayer = makeMcpRegistryLayer();

          const recoveryLayer = Layer.mergeAll(
            mcpLayer,
            ProviderRuntimeRecovery.layer.pipe(
              Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })),
              Layer.provide(
                Layer.succeed(ProviderProcessLedger.ProviderProcessLedger, newServerLedger),
              ),
              Layer.provide(mcpLayer),
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(ProjectionStore.ProjectionStoreV2)({
                    getRecoveryThreadIds: () => Effect.succeed([threadId]),
                    getRuntimeRecoveryProjection: () => Effect.succeed(projection),
                  }),
                  Layer.mock(EventSink.EventSinkV2)({
                    commitCommand: (input) => {
                      committedInput = input;
                      return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
                    },
                  }),
                  IdAllocator.layer,
                  Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
                    runRecoveryOnce: Effect.succeed(false),
                  }),
                  Layer.mock(EffectOutbox.EffectOutboxV2)({
                    listByCommandId: () => Effect.succeed([]),
                    cancelUnsettled: () => Effect.succeed([]),
                    signalCancellations: () => Effect.void,
                    reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
                  }),
                ),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
            const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

            // Pre-crash bearer token held by the surviving provider works before recovery.
            const oldToken = extractBearerToken(
              yield* mcpRegistry.issue({
                threadId,
                providerInstanceId: CLAUDE_INSTANCE,
              }),
            );
            assert.isDefined(yield* mcpRegistry.resolve(oldToken));

            yield* recovery.reconcile("startup");

            // 1. Old detached SIGTERM-ignoring provider is confirmed dead (ESRCH) and stops mutating files.
            assert.isFalse(pidAlive(spawned!.providerPid));
            const writesAfterReap = NodeFS.readFileSync(heartbeatFile, "utf8").length;
            assert.isAbove(writesAfterReap, writesBefore);

            // 2. Old MCP bearer token is permanently retired even after replacement issues a new one.
            assert.isUndefined(yield* mcpRegistry.resolve(oldToken));
            const newToken = extractBearerToken(
              yield* mcpRegistry.issue({
                threadId,
                providerInstanceId: CLAUDE_INSTANCE,
              }),
            );
            assert.notEqual(newToken, oldToken);
            assert.isDefined(yield* mcpRegistry.resolve(newToken));
            assert.isUndefined(yield* mcpRegistry.resolve(oldToken));

            // 3. Recovery proceeded cleanly and enqueued continuation for the replacement run.
            assert.isNotNull(committedInput);
            assert.isTrue(
              committedInput?.effects?.some(
                (effect) => effect.request.type === "provider-runtime.continue",
              ) ?? false,
            );
            assert.deepEqual(
              yield* newServerLedger.ensureClearedForThread({
                threadId,
                providerInstanceId: CLAUDE_INSTANCE,
              }),
              { cleared: true },
            );
            // File size remains frozen after recovery + follow-up clearance I/O.
            assert.equal(NodeFS.readFileSync(heartbeatFile, "utf8").length, writesAfterReap);
          }).pipe(Effect.provide(recoveryLayer));
        } finally {
          if (spawned !== undefined) {
            killQuietly(spawned.providerPid);
            killQuietly(spawned.serverPid);
          }
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
}
