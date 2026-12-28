import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  RuntimeRequestId,
  EnvironmentId,
  MessageId,
  RunId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ShellSnapshot,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";

const ENVIRONMENT_ID = EnvironmentId.make("remote");
const THREAD_ID = ThreadId.make("thread");
const NOW = DateTime.makeUnsafe("2026-09-12T10:00:00.000Z");
const FUTURE = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");
const APPROVAL = {
  id: RuntimeRequestId.make("approval"),
  kind: "command" as const,
  createdAt: NOW,
};
const USER_INPUT = {
  id: RuntimeRequestId.make("input"),
  kind: "user_input" as const,
  createdAt: NOW,
};
const SNAPSHOT: OrchestrationV2ShellSnapshot = {
  snapshotSequence: 1,
  schemaVersion: 2,
  archivedThreads: [],
  projects: [],
  threads: [
    {
      id: THREAD_ID,
      projectId: ProjectId.make("project"),
      title: "Remote thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: ProviderInstanceId.make("codex"),
      lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      activeProviderThreadId: null,
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      itemCount: 0,
      visibleItemCount: 0,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      pullRequests: [],
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
    },
  ],
};

const makeHarness = Effect.fn("TestThreadCommands.makeHarness")(function* (options?: {
  readonly loadEarlier?: () => Effect.Effect<ThreadHistoryController.ThreadHistoryLoadEarlierResult>;
  readonly getThreadProjection?: (input: { readonly threadId: ThreadId }) => Effect.Effect<{
    readonly messages: ReadonlyArray<{
      readonly role: "user" | "assistant" | "system";
      readonly text: string;
      readonly attachments: ReadonlyArray<unknown>;
    }>;
  }>;
}) {
  const requests = yield* Queue.unbounded<{
    command: OrchestrationV2Command;
    reply: Deferred.Deferred<{ sequence: number }, Error>;
  }>();
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: { environmentId: ENVIRONMENT_ID },
    session: yield* SubscriptionRef.make(
      Option.some({
        initialConfig: Effect.succeed({
          environment: { capabilities: { serverResolvedCommandContext: true } },
        }),
        client: {
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
            Effect.gen(function* () {
              const reply = yield* Deferred.make<{ sequence: number }, Error>();
              yield* Queue.offer(requests, { command, reply });
              return yield* Deferred.await(reply);
            }),
          ...(options?.getThreadProjection
            ? { [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: options.getThreadProjection }
            : {}),
        },
      } as unknown as RpcSession),
    ),
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      options?.loadEarlier === undefined
        ? Layer.empty
        : Layer.succeed(
            ThreadHistoryController.ThreadHistoryController,
            ThreadHistoryController.ThreadHistoryController.of({
              boundLongTurns: false,
              register: () => Effect.die("unused"),
              unregister: () => Effect.void,
              loadEarlier: options.loadEarlier,
            } as ThreadHistoryController.ThreadHistoryController["Service"]),
          ),
      Layer.succeed(
        Crypto.Crypto,
        Crypto.make({
          randomBytes: (size) => new Uint8Array(size),
          digest: (_algorithm, data) => Effect.succeed(data),
        }),
      ),
    ),
  );
  const shellStateAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<{
      readonly snapshot: OrchestrationV2ShellSnapshot | null;
      readonly live: boolean;
    }>({ snapshot: SNAPSHOT, live: true }).pipe(Atom.keepAlive),
  );
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.map(shellStateAtom(environmentId), (shell) => shell.snapshot),
  );
  const commands = createThreadEnvironmentAtoms(runtime, snapshotAtom, {
    shellStateAtom,
  });
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const visibleAtom = commands.snapshotAtom(ENVIRONMENT_ID);
  const setSnapshot = (
    environmentId: EnvironmentId,
    snapshot: OrchestrationV2ShellSnapshot | null,
    live?: boolean,
  ) => {
    registry.update(shellStateAtom(environmentId), (current) => ({
      snapshot,
      live: live ?? current.live,
    }));
  };
  registry.mount(visibleAtom);
  return { registry, commands, shellStateAtom, snapshotAtom, setSnapshot, visibleAtom, requests };
});

describe("history loading", () => {
  it.effect("sends a message on the thread while earlier history is loading", () =>
    Effect.gen(function* () {
      const historyStarted = yield* Deferred.make<void>();
      const historyReply =
        yield* Deferred.make<ThreadHistoryController.ThreadHistoryLoadEarlierResult>();
      const h = yield* makeHarness({
        loadEarlier: () =>
          Deferred.succeed(historyStarted, undefined).pipe(
            Effect.andThen(Deferred.await(historyReply)),
          ),
      });
      yield* Effect.addFinalizer(() => Deferred.succeed(historyReply, { _tag: "loaded" }));
      const history = h.commands.loadEarlierHistory.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      yield* Deferred.await(historyStarted);
      const send = h.commands.startTurn.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: {
          threadId: THREAD_ID,
          commandId: CommandId.make("send"),
          message: {
            messageId: MessageId.make("message"),
            role: "user",
            text: "Send while history loads",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });
      // Dispatched after Send on another thread, so it arrives first only if Send is queued.
      const controlThreadId = ThreadId.make("control-thread");
      const control = h.commands.interruptTurn.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: {
          threadId: controlThreadId,
          commandId: CommandId.make("control"),
          runId: RunId.make("control-run"),
        },
      });
      const first = yield* Queue.take(h.requests);
      yield* Deferred.succeed(first.reply, { sequence: 1 });
      yield* Deferred.succeed(historyReply, { _tag: "loaded" });
      const second = yield* Queue.take(h.requests);
      yield* Deferred.succeed(second.reply, { sequence: 2 });
      const results = yield* Effect.promise(() => Promise.all([history, send, control]));

      expect(first.command).toMatchObject({ type: "message.dispatch", threadId: THREAD_ID });
      expect(second.command).toMatchObject({ type: "run.interrupt", threadId: controlThreadId });
      expect(results.map((value) => value._tag)).toEqual(["Success", "Success", "Success"]);
    }),
  );
});

describe("remote thread lifecycle commands", () => {
  const actions = [
    ["settle", {}, { settledOverride: "settled", pinnedAt: null, snoozedUntil: null }],
    ["unsettle", { reason: "user" }, { settledOverride: "active", settledAt: null }],
    ["snooze", { snoozedUntil: "2099-01-01T00:00:00.000Z" }, { snoozedUntil: FUTURE }],
    ["unsnooze", { reason: "user" }, { snoozedUntil: null, snoozedAt: null }],
    ["pin", { orderKey: "a" }, { pinnedAt: expect.any(Object), pinOrderKey: "a" }],
    ["unpin", {}, { pinnedAt: null, pinOrderKey: null }],
    ["setAutoSettle", { enabled: false }, { autoSettleDisabledAt: expect.any(Object) }],
    ["reorderPin", { orderKey: "b" }, { pinOrderKey: "b" }],
    ["reorderActive", { orderKey: "b" }, { activeOrderKey: "b" }],
  ] as const;

  it.effect.each(actions)(
    "shows %s before a delayed remote reply and rolls back a rejection",
    ([action, input, expected]) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const initial = {
          ...SNAPSHOT,
          threads: [
            {
              ...SNAPSHOT.threads[0]!,
              ...(action === "unsettle" || action === "pin"
                ? { settledOverride: "settled" as const, settledAt: NOW }
                : {}),
              ...(action === "unsnooze" || action === "settle" || action === "pin"
                ? { snoozedUntil: FUTURE, snoozedAt: NOW }
                : {}),
              ...(action === "unpin" || action === "settle"
                ? { pinnedAt: NOW, pinOrderKey: "a" }
                : {}),
            },
          ],
        };
        h.setSnapshot(ENVIRONMENT_ID, initial);
        const result = h.commands[action].run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {
            threadId: THREAD_ID,
            commandId: CommandId.make(action),
            reason: "user",
            enabled: false,
            orderKey: "a",
            snoozedUntil: "2099-01-01T00:00:00.000Z",
            ...input,
          },
        });
        expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(expected);
        const request = yield* Queue.take(h.requests);
        expect(h.registry.get(h.snapshotAtom(ENVIRONMENT_ID))).toBe(initial);
        yield* Deferred.fail(request.reply, new Error("Remote rejected the action"));
        expect((yield* Effect.promise(() => result))._tag).toBe("Failure");
        expect(h.registry.get(h.visibleAtom)).toBe(initial);
      }),
  );

  it.effect("keeps the preview after acknowledgement until the matching shell update arrives", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const result = h.commands.settle.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      const request = yield* Queue.take(h.requests);
      yield* Deferred.succeed(request.reply, { sequence: 3 });
      expect((yield* Effect.promise(() => result))._tag).toBe("Success");
      const changed = {
        ...SNAPSHOT,
        snapshotSequence: 2,
        threads: [{ ...SNAPSHOT.threads[0]!, title: "Renamed remotely" }],
      };
      h.setSnapshot(ENVIRONMENT_ID, changed);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject({
        title: "Renamed remotely",
        settledOverride: "settled",
      });
      const confirmed = {
        ...changed,
        snapshotSequence: 3,
        threads: [
          {
            ...changed.threads[0]!,
            settledOverride: "settled" as const,
            settledAt: DateTime.makeUnsafe("2026-09-12T12:00:00.000Z"),
          },
        ],
      };
      h.setSnapshot(ENVIRONMENT_ID, confirmed);
      expect(h.registry.get(h.visibleAtom)).toBe(confirmed);
      h.setSnapshot(ENVIRONMENT_ID, { ...SNAPSHOT, snapshotSequence: 4 });
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBeNull();
    }),
  );

  it.effect(
    "shows a queued reverse action immediately and preserves it if the earlier action fails",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const settle = h.commands.settle.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID },
        });
        const first = yield* Queue.take(h.requests);
        const unsettle = h.commands.unsettle.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, reason: "user" },
        });
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBe("active");
        yield* Deferred.fail(first.reply, new Error("Settle rejected"));
        yield* Effect.promise(() => settle);
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBe("active");
        const second = yield* Queue.take(h.requests);
        expect(second.command.type).toBe("thread.unsettle");
        const confirmed = {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [{ ...SNAPSHOT.threads[0]!, settledOverride: "active" as const }],
        };
        h.setSnapshot(ENVIRONMENT_ID, confirmed);
        yield* Deferred.succeed(second.reply, { sequence: 2 });
        yield* Effect.promise(() => unsettle);
        expect(h.registry.get(h.visibleAtom)).toBe(confirmed);
      }),
  );

  it.effect("isolates environments and does not restore a remotely removed thread", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const otherEnvironment = EnvironmentId.make("other-remote");
      const result = h.commands.settle.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      const request = yield* Queue.take(h.requests);
      expect(h.registry.get(h.commands.snapshotAtom(otherEnvironment))).toBe(SNAPSHOT);
      const removed = { ...SNAPSHOT, snapshotSequence: 2, threads: [] };
      h.setSnapshot(ENVIRONMENT_ID, removed);
      expect(h.registry.get(h.visibleAtom)?.threads).toEqual([]);
      yield* Deferred.fail(request.reply, new Error("Thread removed"));
      yield* Effect.promise(() => result);
      expect(h.registry.get(h.visibleAtom)).toBe(removed);
    }),
  );

  it.effect("keeps pending approvals visible while a lifecycle request is pending", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const blocked = {
        ...SNAPSHOT,
        threads: [{ ...SNAPSHOT.threads[0]!, pendingRuntimeRequest: APPROVAL }],
      };
      h.setSnapshot(ENVIRONMENT_ID, blocked);
      const result = h.commands.settle.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      const request = yield* Queue.take(h.requests);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toBe(blocked.threads[0]);
      yield* Deferred.fail(request.reply, new Error("Approval pending"));
      yield* Effect.promise(() => result);
    }),
  );

  it.effect("waits for the destination before hiding a failed thread with a held queue", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const shell = { ...SNAPSHOT.threads[0]!, status: "failed" as const, heldQueuedCount: 1 };
      h.setSnapshot(ENVIRONMENT_ID, { ...SNAPSHOT, threads: [shell] });
      const result = h.commands.settle.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID },
      });
      const request = yield* Queue.take(h.requests);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toBe(shell);
      yield* Deferred.fail(request.reply, new Error("Denied"));
      yield* Effect.promise(() => result);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toBe(shell);
    }),
  );

  const undoableActions = ["settle", "snooze"] as const;

  it.effect.each(undoableActions)("restores a confirmed %s when a queued undo fails", (action) =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const parked =
        action === "settle" ? { settledOverride: "settled" as const } : { snoozedUntil: FUTURE };
      const awake = action === "settle" ? { settledOverride: "active" } : { snoozedUntil: null };
      const result = h.commands[action].run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, snoozedUntil: "2099-01-01T00:00:00.000Z" },
      });
      const first = yield* Queue.take(h.requests);
      const undo = h.commands[action === "settle" ? "unsettle" : "unsnooze"].run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, reason: "user" },
      });
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(awake);
      yield* Deferred.succeed(first.reply, { sequence: 2 });
      expect((yield* Effect.promise(() => result))._tag).toBe("Success");
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(awake);
      const confirmed = {
        ...SNAPSHOT,
        snapshotSequence: 2,
        threads: [{ ...SNAPSHOT.threads[0]!, ...parked }],
      };
      h.setSnapshot(ENVIRONMENT_ID, confirmed);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(awake);
      const second = yield* Queue.take(h.requests);
      expect(second.command.type).toBe(action === "settle" ? "thread.unsettle" : "thread.unsnooze");
      yield* Deferred.fail(second.reply, new Error("Undo rejected"));
      expect((yield* Effect.promise(() => undo))._tag).toBe("Failure");
      expect(h.registry.get(h.visibleAtom)).toBe(confirmed);
    }),
  );

  it.effect.each(undoableActions)(
    "preserves a newer approval when the %s reply arrives after the shell",
    (action) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const result = h.commands[action].run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, snoozedUntil: "2099-01-01T00:00:00.000Z" },
        });
        const request = yield* Queue.take(h.requests);
        const newer = {
          ...SNAPSHOT,
          snapshotSequence: 3,
          threads: [{ ...SNAPSHOT.threads[0]!, pendingRuntimeRequest: APPROVAL }],
        };
        h.setSnapshot(ENVIRONMENT_ID, newer);
        expect(h.registry.get(h.visibleAtom)?.threads[0]).toBe(newer.threads[0]);
        yield* Deferred.succeed(request.reply, { sequence: 2 });
        expect((yield* Effect.promise(() => result))._tag).toBe("Success");
        expect(h.registry.get(h.visibleAtom)).toBe(newer);
      }),
  );

  it.effect.each(undoableActions)(
    "shows an accepted %s while the shell still has an old input request",
    (action) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const stale = {
          ...SNAPSHOT,
          threads: [{ ...SNAPSHOT.threads[0]!, pendingRuntimeRequest: USER_INPUT }],
        };
        h.setSnapshot(ENVIRONMENT_ID, stale);
        const result = h.commands[action].run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, snoozedUntil: "2099-01-01T00:00:00.000Z" },
        });
        const request = yield* Queue.take(h.requests);
        expect(h.registry.get(h.visibleAtom)?.threads[0]).toBe(stale.threads[0]);
        yield* Deferred.succeed(request.reply, { sequence: 2 });
        expect((yield* Effect.promise(() => result))._tag).toBe("Success");
        expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(
          action === "settle" ? { settledOverride: "settled" } : { snoozedUntil: FUTURE },
        );
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.pendingRuntimeRequest).toBeNull();
        expect(h.registry.get(h.snapshotAtom(ENVIRONMENT_ID))).toBe(stale);
      }),
  );
});

describe("thread move commands", () => {
  const TARGET_PROJECT_ID = ProjectId.make("project-target");
  const TARGET_THREAD_ID = ThreadId.make("thread-target");

  it.effect(
    "dispatches moveToProject while readOpeningRequest is still pending on the same thread",
    () =>
      Effect.gen(function* () {
        const projectionStarted = yield* Deferred.make<void>();
        const projectionReply = yield* Deferred.make<{
          readonly messages: ReadonlyArray<{
            readonly role: "user" | "assistant" | "system";
            readonly text: string;
            readonly attachments: ReadonlyArray<unknown>;
          }>;
        }>();
        const h = yield* makeHarness({
          getThreadProjection: () =>
            Deferred.succeed(projectionStarted, undefined).pipe(
              Effect.andThen(Deferred.await(projectionReply)),
            ),
        });
        yield* Effect.addFinalizer(() => Deferred.succeed(projectionReply, { messages: [] }));

        const opening = h.commands.readOpeningRequest.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID },
        });
        yield* Deferred.await(projectionStarted);

        const move = h.commands.moveToProject.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {
            commandId: CommandId.make("move:concurrent"),
            threadId: THREAD_ID,
            targetProjectId: TARGET_PROJECT_ID,
            targetThreadId: TARGET_THREAD_ID,
            keepsThread: true,
          },
        });

        const dispatched = yield* Queue.take(h.requests);
        expect(dispatched.command.type).toBe("thread.move-to-project");
        // Client-only keepsThread hint must never leak onto the wire command.
        expect("keepsThread" in dispatched.command).toBe(false);

        yield* Deferred.succeed(dispatched.reply, { sequence: 2 });
        expect((yield* Effect.promise(() => move))._tag).toBe("Success");
        yield* Deferred.succeed(projectionReply, {
          messages: [{ role: "user", text: "Hello", attachments: [] }],
        });
        expect((yield* Effect.promise(() => opening))._tag).toBe("Success");
      }),
  );

  it.effect(
    "updates projectId immediately after confirmed in-place move and survives null reconnect snapshots",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const move = h.commands.moveToProject.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {
            commandId: CommandId.make("move:adopt"),
            threadId: THREAD_ID,
            targetProjectId: TARGET_PROJECT_ID,
            targetThreadId: TARGET_THREAD_ID,
            keepsThread: true,
          },
        });
        const request = yield* Queue.take(h.requests);
        // Must not change projectId before the server confirms the move.
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.projectId).toBe(
          SNAPSHOT.threads[0]!.projectId,
        );

        yield* Deferred.succeed(request.reply, { sequence: 4 });
        expect((yield* Effect.promise(() => move))._tag).toBe("Success");
        // Immediately reflects target projectId even while snapshotSequence is still 1.
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.projectId).toBe(TARGET_PROJECT_ID);

        // Transient null snapshot during WS reconnect followed by an older snapshot must not revert it.
        h.setSnapshot(ENVIRONMENT_ID, null);
        expect(h.registry.get(h.visibleAtom)).toBeNull();
        const staleReconnect: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 2,
        };
        h.setSnapshot(ENVIRONMENT_ID, staleReconnect);
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.projectId).toBe(TARGET_PROJECT_ID);

        // Authoritative snapshot at >= sequence clears the overlay cleanly.
        const authoritative: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 4,
          threads: [{ ...SNAPSHOT.threads[0]!, projectId: TARGET_PROJECT_ID }],
        };
        h.setSnapshot(ENVIRONMENT_ID, authoritative);
        expect(h.registry.get(h.visibleAtom)).toBe(authoritative);
      }),
  );

  it.effect("leaves projectId unchanged on restart moves and failed in-place moves", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const restartMove = h.commands.moveToProject.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: {
          commandId: CommandId.make("move:restart"),
          threadId: THREAD_ID,
          targetProjectId: TARGET_PROJECT_ID,
          targetThreadId: TARGET_THREAD_ID,
          keepsThread: false,
        },
      });
      const first = yield* Queue.take(h.requests);
      yield* Deferred.succeed(first.reply, { sequence: 2 });
      expect((yield* Effect.promise(() => restartMove))._tag).toBe("Success");
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.projectId).toBe(
        SNAPSHOT.threads[0]!.projectId,
      );

      const failedAdopt = h.commands.moveToProject.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: {
          commandId: CommandId.make("move:fail"),
          threadId: THREAD_ID,
          targetProjectId: TARGET_PROJECT_ID,
          targetThreadId: TARGET_THREAD_ID,
          keepsThread: true,
        },
      });
      const second = yield* Queue.take(h.requests);
      yield* Deferred.fail(second.reply, new Error("Project archived"));
      expect((yield* Effect.promise(() => failedAdopt))._tag).toBe("Failure");
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.projectId).toBe(
        SNAPSHOT.threads[0]!.projectId,
      );
    }),
  );

  it.effect(
    "keeps a confirmed overlay when reconnect restores a lower-sequence cached snapshot, then clears on live catch-up",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const base: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 10,
        };
        h.setSnapshot(ENVIRONMENT_ID, base);

        const move = h.commands.moveToProject.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {
            commandId: CommandId.make("move:cached-reconnect"),
            threadId: THREAD_ID,
            targetProjectId: TARGET_PROJECT_ID,
            targetThreadId: TARGET_THREAD_ID,
            keepsThread: true,
          },
        });
        const request = yield* Queue.take(h.requests);
        yield* Deferred.succeed(request.reply, { sequence: 12 });
        expect((yield* Effect.promise(() => move))._tag).toBe("Success");
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.projectId).toBe(TARGET_PROJECT_ID);

        // Disconnect clears snapshot, then an older disk-cached snapshot (seq 9 < 10) loads
        // while status is cached/synchronizing (not live). Overlay must survive.
        h.setSnapshot(ENVIRONMENT_ID, null, false);
        const restoredCache: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 9,
        };
        h.setSnapshot(ENVIRONMENT_ID, restoredCache, false);
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.projectId).toBe(TARGET_PROJECT_ID);

        // Once the live stream catches up to >= 12, the overlay clears cleanly.
        const authoritative: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 12,
          threads: [{ ...SNAPSHOT.threads[0]!, projectId: TARGET_PROJECT_ID }],
        };
        h.setSnapshot(ENVIRONMENT_ID, authoritative, true);
        expect(h.registry.get(h.visibleAtom)).toBe(authoritative);
      }),
  );

  it.effect(
    "keeps a confirmed overlay when a single shell write transitions live(10) to synchronizing(9) regardless of mount order",
    () =>
      Effect.gen(function* () {
        const { createOptimisticThreadLifecycle } = yield* Effect.promise(
          () => import("./threadLifecycle.ts"),
        );
        for (const order of ["snapshot-first", "state-first"] as const) {
          const registry = AtomRegistry.make();
          yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
          const base: OrchestrationV2ShellSnapshot = {
            ...SNAPSHOT,
            snapshotSequence: 10,
          };
          const rawShell = Atom.make<{
            readonly snapshot: OrchestrationV2ShellSnapshot | null;
            readonly status: "live" | "synchronizing";
          }>({ snapshot: base, status: "live" }).pipe(Atom.keepAlive);
          const derivedSnapshot = Atom.map(rawShell, (shell) => shell.snapshot);
          const derivedState = Atom.map(rawShell, (shell) => ({
            snapshot: shell.snapshot,
            live: shell.status === "live",
          }));
          const optimistic = createOptimisticThreadLifecycle(() => derivedSnapshot, {
            shellStateAtom: () => derivedState,
          });
          const visible = optimistic.snapshotAtom(ENVIRONMENT_ID);
          if (order === "state-first") registry.mount(derivedState);
          registry.mount(visible);
          const moveCommand = optimistic.wrap(
            {
              label: "test-move",
              run: async () => AsyncResult.success({ sequence: 12 }),
            },
            (thread) => ({ ...thread, projectId: TARGET_PROJECT_ID }),
          );
          const outcome = yield* Effect.promise(() =>
            moveCommand.run(registry, {
              environmentId: ENVIRONMENT_ID,
              input: { threadId: THREAD_ID },
            }),
          );
          expect(outcome._tag).toBe("Success");
          expect(registry.get(visible)?.threads[0]?.projectId).toBe(TARGET_PROJECT_ID);

          const emissions: Array<ProjectId | undefined> = [];
          const unsubscribe = registry.subscribe(visible, (snapshot) => {
            emissions.push(snapshot?.threads[0]?.projectId);
          });
          yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

          // Single atomic write changing both snapshot (10 -> 9) and status (live -> synchronizing)
          // without an intervening null snapshot must never drop the confirmed overlay.
          registry.set(rawShell, {
            snapshot: { ...SNAPSHOT, snapshotSequence: 9 },
            status: "synchronizing",
          });
          expect(registry.get(visible)?.threads[0]?.projectId).toBe(TARGET_PROJECT_ID);
          expect(emissions).not.toContain(SNAPSHOT.threads[0]!.projectId);
        }
      }),
  );

  it.effect(
    "never emits the previous project when a single shell write catches up from live(10) to live(12) regardless of mount order",
    () =>
      Effect.gen(function* () {
        const { createOptimisticThreadLifecycle } = yield* Effect.promise(
          () => import("./threadLifecycle.ts"),
        );
        for (const order of ["snapshot-first", "state-first"] as const) {
          const registry = AtomRegistry.make();
          yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
          const base: OrchestrationV2ShellSnapshot = {
            ...SNAPSHOT,
            snapshotSequence: 10,
          };
          const rawShell = Atom.make<{
            readonly snapshot: OrchestrationV2ShellSnapshot | null;
            readonly status: "live" | "synchronizing";
          }>({ snapshot: base, status: "live" }).pipe(Atom.keepAlive);
          const derivedSnapshot = Atom.map(rawShell, (shell) => shell.snapshot);
          const derivedState = Atom.map(rawShell, (shell) => ({
            snapshot: shell.snapshot,
            live: shell.status === "live",
          }));
          const optimistic = createOptimisticThreadLifecycle(() => derivedSnapshot, {
            shellStateAtom: () => derivedState,
          });
          const visible = optimistic.snapshotAtom(ENVIRONMENT_ID);
          if (order === "state-first") registry.mount(derivedState);
          registry.mount(visible);
          const moveCommand = optimistic.wrap(
            {
              label: "test-move",
              run: async () => AsyncResult.success({ sequence: 12 }),
            },
            (thread) => ({ ...thread, projectId: TARGET_PROJECT_ID }),
          );
          const outcome = yield* Effect.promise(() =>
            moveCommand.run(registry, {
              environmentId: ENVIRONMENT_ID,
              input: { threadId: THREAD_ID },
            }),
          );
          expect(outcome._tag).toBe("Success");
          expect(registry.get(visible)?.threads[0]?.projectId).toBe(TARGET_PROJECT_ID);

          const emissions: Array<ProjectId | undefined> = [];
          const unsubscribe = registry.subscribe(visible, (snapshot) => {
            emissions.push(snapshot?.threads[0]?.projectId);
          });
          yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

          const authoritative: OrchestrationV2ShellSnapshot = {
            ...SNAPSHOT,
            snapshotSequence: 12,
            threads: [{ ...SNAPSHOT.threads[0]!, projectId: TARGET_PROJECT_ID }],
          };
          registry.set(rawShell, {
            snapshot: authoritative,
            status: "live",
          });
          expect(registry.get(visible)).toBe(authoritative);
          expect(emissions.length).toBeGreaterThan(0);
          expect(emissions).not.toContain(SNAPSHOT.threads[0]!.projectId);
          expect(emissions.every((projectId) => projectId === TARGET_PROJECT_ID)).toBe(true);
        }
      }),
  );

  it.effect(
    "drops a confirmed overlay once an authoritative live snapshot confirms a host sequence reset",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const base: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 10,
        };
        h.setSnapshot(ENVIRONMENT_ID, base, true);

        const move = h.commands.moveToProject.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {
            commandId: CommandId.make("move:reset"),
            threadId: THREAD_ID,
            targetProjectId: TARGET_PROJECT_ID,
            targetThreadId: TARGET_THREAD_ID,
            keepsThread: true,
          },
        });
        const request = yield* Queue.take(h.requests);
        yield* Deferred.succeed(request.reply, { sequence: 12 });
        expect((yield* Effect.promise(() => move))._tag).toBe("Success");
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.projectId).toBe(TARGET_PROJECT_ID);

        // Single-write synchronizing reset snapshot (not yet live) keeps the overlay until synchronized.
        const resetSnapshot: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 1,
        };
        h.setSnapshot(ENVIRONMENT_ID, resetSnapshot, false);
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.projectId).toBe(TARGET_PROJECT_ID);

        // Marking the same reset snapshot live drops the stale overlay immediately.
        h.setSnapshot(ENVIRONMENT_ID, resetSnapshot, true);
        expect(h.registry.get(h.visibleAtom)).toBe(resetSnapshot);
      }),
  );
});
