import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  OpenCodeSettings,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2RuntimeRequest,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as ServerConfig from "../../config.ts";
import type { OpenCodeRuntimeShape } from "../../provider/opencodeRuntime.ts";
import * as IdAllocator from "../IdAllocator.ts";
import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { makeOpenCodeAdapterV2 } from "./OpenCodeAdapterV2.ts";

const SETTINGS = Schema.decodeSync(OpenCodeSettings)({});

/** A native event stream the test pushes into; each push resolves once the next one is read. */
function eventStream() {
  const queued: Array<unknown> = [];
  const waiters: Array<(value: IteratorResult<unknown>) => void> = [];
  return {
    push(value: unknown) {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter({ done: false, value });
      else queued.push(value);
    },
    stream: {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          queued.length > 0
            ? Promise.resolve({ done: false as const, value: queued.shift() })
            : new Promise<IteratorResult<unknown>>((resolve) => waiters.push(resolve)),
      }),
    },
  };
}

const ask = (id: string, patterns: ReadonlyArray<string>, always: ReadonlyArray<string>) => ({
  type: "permission.asked",
  properties: { id, sessionID: "root", permission: "bash", patterns, always, metadata: {} },
});

/** A Supervised runtime on one root session, with a turn running on it. */
const openSupervised = Effect.fn("openSupervised")(function* (suffix: string) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const native = eventStream();
  const replies: Array<{ requestID: string; reply: string }> = [];
  const client = {
    event: { subscribe: async () => ({ stream: native.stream }) },
    session: {
      create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
      promptAsync: async () => ({ data: true }),
      abort: async () => ({ data: true }),
      children: async () => ({ data: [] }),
    },
    permission: {
      reply: async (input: { requestID: string; reply: string }) => {
        replies.push({ requestID: input.requestID, reply: input.reply });
        return { data: true };
      },
    },
  };
  const instanceId = ProviderInstanceId.make(`opencode-${suffix}`);
  const threadId = ThreadId.make(`thread-opencode-${suffix}`);
  const modelSelection = { instanceId, model: "anthropic/claude-sonnet", options: [] };
  const policy = ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: "/workspace",
  });
  const adapter = makeOpenCodeAdapterV2({
    instanceId,
    settings: SETTINGS,
    environment: {},
    runtime: {
      connectToOpenCodeServer: () => Effect.succeed({ url: "http://test.invalid", external: true }),
      createOpenCodeSdkClient: () => client,
    } as unknown as OpenCodeRuntimeShape,
    idAllocator,
    serverConfig: {
      cwd: "/workspace",
      attachmentsDir: "/tmp/attachments",
    } as ServerConfig.ServerConfig["Service"],
  });
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`session-opencode-${suffix}`),
    modelSelection,
    runtimePolicy: policy,
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy: policy,
  });
  const now = yield* DateTime.now;
  yield* runtime.startTurn({
    appThread: {
      id: threadId,
      projectId: ProjectId.make(`project-opencode-${suffix}`),
      title: suffix,
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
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
    },
    threadId,
    runId: RunId.make(`run-${suffix}`),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make(`attempt-${suffix}`),
    rootNodeId: NodeId.make(`node-${suffix}`),
    providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${suffix}`),
      text: "install the packages",
      attachments: [],
    },
    modelSelection,
    runtimePolicy: policy,
  });
  // The requests OpenCode's asks reach the user as, in order.
  const requests = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) =>
      event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
        ? Queue.offer(requests, event.runtimeRequest)
        : Effect.void,
    ),
    Effect.forkScoped,
  );
  const nextRequest = Queue.take(requests);
  return { native, nextRequest, replies, runtime };
});

describe("OpenCode 1.x Always allow this session", () => {
  it.effect("answers OpenCode once: its always reply would hold for the whole project", () =>
    Effect.gen(function* () {
      const harness = yield* openSupervised("grant-once");
      harness.native.push(ask("perm_1", ["npm install"], ["npm *"]));
      const request = yield* harness.nextRequest;
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: request.id,
        decision: "acceptForSession",
      });
      assert.deepEqual(harness.replies, [{ requestID: "perm_1", reply: "once" }]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("approves a later ask the grant covers in the same session without asking", () =>
    Effect.gen(function* () {
      const harness = yield* openSupervised("grant-covers");
      harness.native.push(ask("perm_1", ["npm install"], ["npm *"]));
      const first = yield* harness.nextRequest;
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: first.id,
        decision: "acceptForSession",
      });
      harness.native.push(ask("perm_2", ["npm test"], ["npm *"]));
      harness.native.push(ask("perm_3", ["rm -rf build"], ["rm *"]));
      // perm_2 is answered by the grant; only perm_3 reaches the user.
      const next = yield* harness.nextRequest;
      assert.equal(next.nativeRequestRef?.nativeId, "perm_3");
      assert.deepEqual(harness.replies, [
        { requestID: "perm_1", reply: "once" },
        { requestID: "perm_2", reply: "once" },
      ]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );
});
