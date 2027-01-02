import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@specweave-studio/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Fiber from "effect/Fiber";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import { McpLaunchBudgetTracker, guardLaunchBudgetCallers } from "./McpLaunchBudget.ts";

const makeStaticScope = (sessionId: string): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: {
    staticToken: true,
    sessionId,
    label: `token-${sessionId}`,
    access: "auto",
    projectIds: [ProjectId.make("proj-1")],
    allowFleet: false,
  },
});

const coordinatorScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "client:coord-1",
  thread: undefined,
  client: {
    principal: {
      kind: "coordinator",
      environmentId: EnvironmentId.make("coord-env-1"),
    },
    sessionId: "coord-1",
    label: "fleet-coordinator",
    access: "full-access",
    allowFleet: true,
  },
};

const threadScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "thread:thr_owner_1",
  thread: {
    threadId: ThreadId.make("thr_owner_1"),
    providerSessionId: "provider:thr_owner_1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
};

describe("McpLaunchBudget", () => {
  it.effect(
    "atomically enforces maxConcurrent across 10 parallel studio_thread_launch calls and releases slots on exit",
    () =>
      Effect.gen(function* () {
        const tracker = new McpLaunchBudgetTracker({
          maxConcurrent: 4,
          maxPerWindow: 20,
          windowMs: 60_000,
        });
        const gate = yield* Deferred.make<void>();
        let inFlight = 0;
        let peakConcurrent = 0;

        const handlers = guardLaunchBudgetCallers(
          {
            studio_thread_launch: (_params: { readonly prompt: string }) =>
              Effect.gen(function* () {
                inFlight += 1;
                if (inFlight > peakConcurrent) peakConcurrent = inFlight;
                yield* Deferred.await(gate);
                inFlight -= 1;
                return { launched: true };
              }),
          },
          tracker,
        );

        const scope = makeStaticScope("tok_parallel");
        const fibers = yield* Effect.forEach(
          Array.from({ length: 10 }, (_, idx) => idx),
          (idx) =>
            Effect.forkChild(
              Effect.exit(
                handlers
                  .studio_thread_launch({ prompt: `run-${idx}` })
                  .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope)),
              ),
            ),
        );

        // Let all 10 fibers execute their synchronous acquire step before releasing the gate.
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.strictEqual(peakConcurrent, 4);
        assert.strictEqual(tracker.snapshot("client:tok_parallel").active, 4);

        yield* Deferred.succeed(gate, undefined);
        const exits = yield* Effect.forEach(fibers, Fiber.join);

        const succeeded = exits.filter(Exit.isSuccess);
        const failed = exits.filter(Exit.isFailure);
        assert.strictEqual(succeeded.length, 4);
        assert.strictEqual(failed.length, 6);
        for (const failure of failed) {
          const err = failure.cause.reasons
            .filter((r) => r._tag === "Fail")
            .map((r) => r.error)[0] as OrchestratorMcpFailure | undefined;
          assert.isDefined(err);
          assert.strictEqual(err!.code, "delegation_limit");
        }

        // Slots are released after completion, so a follow-up launch succeeds (positive control).
        assert.strictEqual(tracker.snapshot("client:tok_parallel").active, 0);
        const next = yield* handlers
          .studio_thread_launch({ prompt: "after-release" })
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
        assert.deepStrictEqual(next, { launched: true });
      }),
  );

  it.effect(
    "enforces sliding-window launch rate cap and multi-thread create_threads accounting",
    () =>
      Effect.gen(function* () {
        const tracker = new McpLaunchBudgetTracker({
          maxConcurrent: 4,
          maxPerWindow: 5,
          windowMs: 60_000,
        });
        const handlers = guardLaunchBudgetCallers(
          {
            create_threads: (params: { readonly threads: ReadonlyArray<unknown> }) =>
              Effect.succeed({ count: params.threads.length }),
          },
          tracker,
        );

        const scope = makeStaticScope("tok_window");

        // Batch of 5 exceeds maxConcurrent (4) -> refused immediately without consuming budget.
        const tooManyAtOnce = yield* Effect.exit(
          handlers
            .create_threads({ threads: [1, 2, 3, 4, 5] })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope)),
        );
        assert.isTrue(Exit.isFailure(tooManyAtOnce));
        assert.strictEqual(tracker.snapshot("client:tok_window").recentCount, 0);

        // Two batches of 3 + 2 = 5 succeed within maxPerWindow.
        const batch1 = yield* handlers
          .create_threads({ threads: [1, 2, 3] })
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
        assert.deepStrictEqual(batch1, { count: 3 });

        const batch2 = yield* handlers
          .create_threads({ threads: [4, 5] })
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
        assert.deepStrictEqual(batch2, { count: 2 });

        // 6th launch in the same 60s window is refused.
        const overWindow = yield* Effect.exit(
          handlers
            .create_threads({ threads: [6] })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope)),
        );
        assert.isTrue(Exit.isFailure(overWindow));

        // Independent token has its own budget (positive control).
        const otherScope = makeStaticScope("tok_other");
        const otherBatch = yield* handlers
          .create_threads({ threads: [1, 2] })
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, otherScope));
        assert.deepStrictEqual(otherBatch, { count: 2 });
      }),
  );

  it.effect(
    "preserves coordinator and in-thread callers without applying external static-token budgets",
    () =>
      Effect.gen(function* () {
        const tracker = new McpLaunchBudgetTracker({
          maxConcurrent: 1,
          maxPerWindow: 1,
          windowMs: 60_000,
        });
        const handlers = guardLaunchBudgetCallers(
          {
            delegate_task: () => Effect.succeed({ delegated: true }),
          },
          tracker,
        );

        const coord1 = yield* handlers
          .delegate_task()
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, coordinatorScope));
        const coord2 = yield* handlers
          .delegate_task()
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, coordinatorScope));
        assert.deepStrictEqual(coord1, { delegated: true });
        assert.deepStrictEqual(coord2, { delegated: true });

        const thread1 = yield* handlers
          .delegate_task()
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope));
        const thread2 = yield* handlers
          .delegate_task()
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope));
        assert.deepStrictEqual(thread1, { delegated: true });
        assert.deepStrictEqual(thread2, { delegated: true });
      }),
  );

  it.effect(
    "tracks running async launched threads against maxConcurrent and covers studio_thread_fork and run_scheduled_task_now",
    () =>
      Effect.gen(function* () {
        const runningThreads = new Set<string>();
        const fakeThreads = {
          getThreadShell: (threadId: ThreadId) =>
            Effect.succeed({
              id: threadId,
              deletedAt: null,
              activeRunId: runningThreads.has(threadId) ? "run-active" : null,
            }),
        } as unknown as import("../orchestration-v2/ThreadManagementService.ts").ThreadManagementService["Service"];

        const tracker = new McpLaunchBudgetTracker({
          maxConcurrent: 2,
          maxPerWindow: 20,
          windowMs: 60_000,
        });
        const handlers = guardLaunchBudgetCallers(
          {
            studio_thread_fork: (params: { readonly id: string }) =>
              Effect.sync(() => {
                runningThreads.add(params.id);
                return { sequence: 1, targetThreadId: params.id };
              }),
            run_scheduled_task_now: (params: { readonly id: string }) =>
              Effect.sync(() => {
                runningThreads.add(params.id);
                return { threadId: params.id, status: "queued" };
              }),
          },
          tracker,
          { threads: Option.some(fakeThreads) },
        );

        const scope = makeStaticScope("tok_async_track");

        // Two sequential async launches fill maxConcurrent=2 because their threads stay active.
        yield* handlers
          .studio_thread_fork({ id: "thr_async_1" })
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
        yield* handlers
          .run_scheduled_task_now({ id: "thr_async_2" })
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));

        // 3rd sequential async launch is refused while both threads are still running.
        const blocked = yield* Effect.exit(
          handlers
            .studio_thread_fork({ id: "thr_async_3" })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope)),
        );
        assert.isTrue(Exit.isFailure(blocked));

        // Once one thread finishes (activeRunId becomes null), the slot is reclaimed.
        runningThreads.delete("thr_async_1");
        const allowed = yield* handlers
          .studio_thread_fork({ id: "thr_async_3" })
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
        assert.deepStrictEqual(allowed, { sequence: 1, targetThreadId: "thr_async_3" });
      }),
  );

  it.effect(
    "refunds sliding-window rate budget when a launch fails validation without starting a thread",
    () =>
      Effect.gen(function* () {
        const tracker = new McpLaunchBudgetTracker({
          maxConcurrent: 2,
          maxPerWindow: 2,
          windowMs: 60_000,
        });
        const handlers = guardLaunchBudgetCallers(
          {
            studio_thread_launch: (params: { readonly fail?: boolean }) =>
              params.fail
                ? Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "bad worktree",
                    }),
                  )
                : Effect.succeed({ threadId: "thr_ok", status: "completed" }),
          },
          tracker,
        );
        const scope = makeStaticScope("tok_refund");
        for (let i = 0; i < 4; i += 1) {
          const res = yield* Effect.exit(
            handlers
              .studio_thread_launch({ fail: true })
              .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope)),
          );
          assert.isTrue(Exit.isFailure(res));
        }
        const nowMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        assert.strictEqual(tracker.snapshot("client:tok_refund", nowMs).recentCount, 0);
        const ok = yield* handlers
          .studio_thread_launch({})
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
        assert.deepStrictEqual(ok, { threadId: "thr_ok", status: "completed" });
        assert.strictEqual(tracker.snapshot("client:tok_refund", nowMs).recentCount, 1);
      }),
  );
});
