import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2CreationSource,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { fixtureProjectDatabase } from "../project/ProjectWorkspace.testkit.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type { ProviderAdapterV2Shape } from "./ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const projectId = ProjectId.make("project:ultrathink");
const claude = ProviderInstanceId.make("claudeAgent");
const selection = (
  effort: string | null,
  model = "claude-opus-5-5",
  fastMode = true,
): ModelSelection => ({
  instanceId: claude,
  model,
  options: [
    ...(effort === null ? [] : [{ id: "effort", value: effort }]),
    { id: "fastMode", value: fastMode },
  ],
});
const adapter = {
  instanceId: claude,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapterV2Shape;
const layerDatabase = fixtureProjectDatabase([projectId]);
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProviderReplayHarness.layerWithRegistry(
    { name: "ultrathink" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

/** A thread saved at `saved`, one message carrying `picked`, and what both became. */
const sendOne = (input: {
  readonly name: string;
  readonly saved: ModelSelection;
  readonly picked: ModelSelection;
  readonly text?: string;
  readonly createdBy?: "user" | "agent";
  readonly creationSource?: OrchestrationV2CreationSource;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`thread:${input.name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${input.name}`),
      threadId,
      projectId,
      title: "Ultrathink",
      modelSelection: input.saved,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "mobile",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${input.name}`),
      threadId,
      messageId: MessageId.make(`message:${input.name}`),
      text: input.text ?? "Find the bug",
      attachments: [],
      modelSelection: input.picked,
      dispatchMode: { type: "start_immediately" },
      createdBy: input.createdBy ?? "user",
      creationSource: input.creationSource ?? "mobile",
    });
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      text: projection.messages[0]?.text,
      saved: projection.thread.modelSelection,
      run: projection.runs[0]?.modelSelection,
    };
  });

it.effect(
  "sends an Ultrathink picked on a phone with that message and keeps the saved effort",
  () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* sendOne({
          name: "saved-low",
          saved: selection("low"),
          picked: selection("ultrathink"),
        }),
        { text: "Ultrathink:\nFind the bug", saved: selection("low"), run: selection("low") },
      );

      // Another model has no effort saved here, so it starts at its own default.
      const other = selection(null, "claude-sonnet-5-5", false);
      assert.deepEqual(
        yield* sendOne({
          name: "other-model",
          saved: selection("low"),
          picked: selection("ultrathink", "claude-sonnet-5-5", false),
        }),
        { text: "Ultrathink:\nFind the bug", saved: other, run: other },
      );

      // A slash command stays a command.
      assert.equal(
        (yield* sendOne({
          name: "slash",
          saved: selection("low"),
          picked: selection("ultrathink"),
          text: "/compact",
        })).text,
        "/compact",
      );

      // An Ultrathink saved before this rule is repeated by every message; it is no new pick.
      assert.deepEqual(
        yield* sendOne({
          name: "saved-ultrathink",
          saved: selection("ultrathink"),
          picked: selection("ultrathink"),
        }),
        { text: "Find the bug", saved: selection("ultrathink"), run: selection("ultrathink") },
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps an Ultrathink an agent asked for as the thread's effort", () =>
  Effect.gen(function* () {
    assert.deepEqual(
      yield* sendOne({
        name: "agent",
        saved: selection("low"),
        picked: selection("ultrathink"),
        createdBy: "agent",
        creationSource: "mcp",
      }),
      { text: "Find the bug", saved: selection("ultrathink"), run: selection("ultrathink") },
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("puts back the effort of the message queued before it, not the thread's older one", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const queued = (
      name: string,
      saved: ModelSelection,
      picks: ReadonlyArray<ModelSelection>,
      type: "queue_after_active" | "start_immediately" = "queue_after_active",
    ) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread:${name}`);
        yield* sendOne({ name, saved, picked: saved });
        for (const [index, modelSelection] of picks.entries()) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`queue:${name}:${index}`),
            threadId,
            messageId: MessageId.make(`queued:${name}:${index}`),
            text: `Queued ${index}`,
            attachments: [],
            modelSelection,
            dispatchMode: { type },
            createdBy: "user",
            creationSource: "mobile",
          });
        }
        return (yield* orchestrator.getThreadProjection(threadId)).runs
          .filter((run) => run.status === "queued")
          .map((run) => run.modelSelection);
      });
    const low = selection("low");
    const ultrathink = selection("ultrathink");
    assert.deepEqual(yield* queued("queued-effort", selection("high"), [low, ultrathink]), [
      low,
      low,
    ]);
    // A phone that has not seen the running turn asks for an immediate start, which queues too.
    assert.deepEqual(
      yield* queued("late-start", selection("high"), [low, ultrathink], "start_immediately"),
      [low, low],
    );
    // The thread's own older Ultrathink is replaced by the queued pick too.
    assert.deepEqual(yield* queued("queued-legacy", ultrathink, [low, ultrathink]), [low, low]);
    const other = selection("low", "claude-sonnet-5-5", false);
    assert.deepEqual(
      yield* queued("queued-model", selection("high"), [
        other,
        selection("ultrathink", "claude-sonnet-5-5", false),
      ]),
      [other, other],
    );
    // Queued work on another model does not hide the effort saved for this one.
    assert.deepEqual(yield* queued("back-to-thread", low, [other, ultrathink]), [other, low]);
    assert.deepEqual(yield* queued("back-to-queued", selection("high"), [low, other, ultrathink]), [
      low,
      other,
      low,
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the thread's effort when the message starts ahead of a held queue", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:held");
    const high = selection("high");
    yield* sendOne({ name: "held", saved: high, picked: high });
    const send = (name: string, modelSelection: ModelSelection) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`held:${name}`),
        threadId,
        messageId: MessageId.make(`held:${name}`),
        text: name,
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "mobile",
      });
    yield* send("queued", selection("low"));
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("held:stop"),
      threadId,
      runId: (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id,
      holdQueue: true,
    });
    // Nothing runs now, so this starts first, whatever mode the phone asked for.
    yield* send("now", selection("ultrathink"));
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const run = projection.runs.find((candidate) => candidate.userMessageId === "held:now");
    assert.notEqual(run?.status, "queued");
    assert.deepEqual(run?.modelSelection, high);
    assert.deepEqual(projection.thread.modelSelection, high);
  }).pipe(Effect.provide(layerTest)),
);
