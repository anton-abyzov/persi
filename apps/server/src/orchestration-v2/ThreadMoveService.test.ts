import { fixtureProjectDatabase } from "../project/ProjectWorkspace.testkit.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { assert, it } from "@effect/vitest";
import {
  type CardAnswerProvenance,
  CommandId,
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as DeclaredRepositories from "../project/DeclaredRepositories.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type { ProviderAdapterV2Shape } from "./ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadMove from "./ThreadMoveService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const sourceProjectId = ProjectId.make("project:move-source");
const targetProjectId = ProjectId.make("project:move-target");
const archivedProjectId = ProjectId.make("project:move-archived");
const otherProjectId = ProjectId.make("project:move-other");
const scratchProjectId = ProjectId.make("project:move-scratch");
const assistantProjectId = ProjectId.make("project:move-aide");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.1-codex" };
const targetModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.2-codex" };

const projectRow = (
  id: ProjectId,
  title: string,
  archived = false,
  kind: "code" | "personal" = "code",
) => ({
  id,
  title,
  workspaceRoot: `/repos/${title}`,
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: id === targetProjectId ? targetModel : modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  workspaceSettings: { ...DEFAULT_PROJECT_WORKSPACE_SETTINGS, archived, kind },
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
});
const projectsById = new Map([
  [sourceProjectId, projectRow(sourceProjectId, "specweave")],
  [targetProjectId, projectRow(targetProjectId, "EasyChamp")],
  [archivedProjectId, projectRow(archivedProjectId, "Old", true)],
  [otherProjectId, projectRow(otherProjectId, "vskill")],
  [scratchProjectId, projectRow(scratchProjectId, "No project")],
  [assistantProjectId, projectRow(assistantProjectId, "Persi", false, "personal")],
]);

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapterV2Shape;

// No effect worker: runs stay unstarted, so Stop ends them without a provider.
const layerDatabase = fixtureProjectDatabase([
  sourceProjectId,
  targetProjectId,
  archivedProjectId,
  otherProjectId,
  scratchProjectId,
  assistantProjectId,
]);
const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
  { name: "thread-move" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: layerDatabase, runEffectWorker: false },
);
const layerThreads = ThreadManagement.layer.pipe(Layer.provideMerge(layerOrchestrator));
const layerProjects = Layer.succeed(ProjectService.ProjectService, {
  create: () => Effect.die("unused"),
  bootstrap: () => Effect.die("unused"),
  update: () => Effect.die("unused"),
  delete: () => Effect.die("unused"),
  deleteThreads: () => Effect.die("unused"),
  getById: (id) => Effect.succeed(Option.fromNullishOr(projectsById.get(id))),
  getByWorkspaceRoot: () => Effect.succeed(Option.none()),
  snapshot: Effect.die("unused"),
  getShell: () => Effect.die("unused"),
  listShells: () => Effect.die("unused"),
} as ProjectService.ProjectService["Service"]);
const layerLaunch = ThreadLaunch.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreads,
      layerProjects,
      CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
      IdAllocator.layer,
      DeclaredRepositories.layerNone,
      WorktreeSetupTracker.layer,
      Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
      Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
      Layer.mock(GitWorkflow.GitWorkflowService)({ isRepository: () => Effect.succeed(true) }),
      Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
        runForThread: () => Effect.succeed({ status: "no-script" as const }),
      }),
      Layer.mock(TextGeneration.TextGeneration)({}),
      ServerSettings.layerTest(),
      ProviderRegistryMock.layer(),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        folderForThread: () => Effect.succeed(Option.none()),
      }),
    ),
  ),
);
const layerTest = ThreadMove.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerThreads,
      layerLaunch,
      layerProjects,
      // The target project asks for approvals; its threads must too.
      ServerSettings.layerTest({
        projectSettingsOverrides: {
          [targetProjectId]: { defaultRuntimeMode: "approval-required" },
          // The other project runs in Full access.
          [otherProjectId]: { defaultRuntimeMode: "full-access" },
        },
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratch: (projectId) => Effect.succeed(projectId === scratchProjectId),
        ensureScratchProject: Effect.succeed({ projectId: scratchProjectId }),
      }),
      layerDatabase,
      CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
    ),
  ),
);

/** The person in this machine's own app. */
const byYou = Effect.succeed<CardAnswerProvenance>({ presence: "person", route: "own-app" });

const createThread = (
  threadId: ThreadId,
  projectId = sourceProjectId,
  runtimeMode: "approval-required" | "full-access" = "full-access",
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: "Audit EasyChamp",
      modelSelection,
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

const send = (threadId: ThreadId, text: string, type: "start_immediately" | "queue_after_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

const moveCommand = (
  threadId: ThreadId,
  targetThreadId: ThreadId,
  overrides: Partial<ThreadMove.ThreadMoveCommand> = {},
): ThreadMove.ThreadMoveCommand => ({
  type: "thread.move-to-project",
  commandId: CommandId.make(`move:${threadId}`),
  threadId,
  targetProjectId,
  targetThreadId,
  createdBy: "user",
  creationSource: "web",
  ...overrides,
});

const liveStatuses = new Set(["preparing", "queued", "starting", "running", "waiting"]);

it.effect("restarts a cancelled thread empty in the target project and archives the source", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const source = ThreadId.make("thread:move-idle");
    const target = ThreadId.make("thread:move-idle-target");
    yield* createThread(source);
    yield* send(source, "Audit EasyChamp", "start_immediately");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("user-cancel"),
      threadId: source,
    });

    const result = yield* moves.move(moveCommand(source, target), byYou);
    assert.equal(result.started, false);

    const moved = yield* orchestrator.getThreadProjection(target);
    assert.equal(moved.thread.projectId, targetProjectId);
    assert.deepEqual(moved.thread.modelSelection, targetModel);
    assert.equal(moved.thread.runtimeMode, "approval-required");
    assert.equal(moved.thread.worktreePath, null);
    assert.equal(moved.thread.movedFrom?.threadId, source);
    assert.equal(moved.thread.movedFrom?.projectId, sourceProjectId);
    // Fresh: no history and nothing resumed from the cancelled turn.
    assert.equal(moved.runs.length, 0);
    assert.equal(moved.messages.length, 0);

    const original = yield* orchestrator.getThreadProjection(source);
    assert.equal(original.thread.projectId, sourceProjectId);
    assert.notEqual(original.thread.archivedAt, null);
    assert.equal(original.thread.movedTo?.threadId, target);
    assert.equal(original.thread.movedTo?.projectId, targetProjectId);
    // History stays where it happened.
    assert.equal(original.messages.length, 1);

    const shell = yield* orchestrator.getThreadShell(source);
    assert.equal(shell?.movedTo?.threadId, target);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stops a working thread, discards its queue and starts the request in the target", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const source = ThreadId.make("thread:move-running");
    const target = ThreadId.make("thread:move-running-target");
    yield* createThread(source);
    yield* send(source, "first", "start_immediately");
    yield* send(source, "queued follow-up", "queue_after_active");
    const parentRun = (yield* orchestrator.getThreadProjection(source)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate:move"),
      parentThreadId: source,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "child audit",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const child = (yield* orchestrator.getThreadProjection(source)).subagents.find(
      (task) => task.prompt === "child audit",
    )!.childThreadId!;

    const result = yield* moves.move(
      moveCommand(source, target, {
        start: { messageId: MessageId.make("message:move-start"), text: "Audit EasyChamp" },
      }),
      byYou,
    );
    assert.equal(result.started, true);

    const original = yield* orchestrator.getThreadProjection(source);
    assert.isFalse(original.runs.some((run) => liveStatuses.has(run.status)));
    assert.equal(
      original.runs.find((run) => run.queuePosition !== null),
      undefined,
    );
    const childProjection = yield* orchestrator.getThreadProjection(child);
    assert.isFalse(childProjection.runs.some((run) => liveStatuses.has(run.status)));

    const moved = yield* orchestrator.getThreadProjection(target);
    assert.equal(moved.runs.length, 1);
    assert.deepEqual(
      moved.messages.map((message) => message.text),
      ["Audit EasyChamp"],
    );

    // The old thread cannot be talked back into the wrong project.
    const late = yield* Effect.exit(send(source, "keep going", "start_immediately"));
    assert.isTrue(Exit.isFailure(late));
    assert.include(String(late), "moved to another project");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a repeated move replays instead of creating a second thread", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const source = ThreadId.make("thread:move-retry");
    const target = ThreadId.make("thread:move-retry-target");
    yield* createThread(source);
    yield* moves.move(moveCommand(source, target), byYou);
    yield* moves.move(moveCommand(source, target), byYou);
    const moved = yield* orchestrator.getThreadProjection(target);
    assert.equal(moved.thread.movedFrom?.threadId, source);

    const elsewhere = yield* Effect.exit(
      moves.move(
        moveCommand(source, ThreadId.make("thread:move-retry-other"), {
          commandId: CommandId.make("move:again"),
        }),
        byYou,
      ),
    );
    assert.isTrue(Exit.isFailure(elsewhere));
    assert.include(String(elsewhere), "already moved");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("moves an archived thread without unarchiving it, and keeps it from waking", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const source = ThreadId.make("thread:move-archived-source");
    const target = ThreadId.make("thread:move-archived-target");
    yield* createThread(source);
    yield* send(source, "Audit EasyChamp", "start_immediately");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("archived-cancel"),
      threadId: source,
    });
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archived-archive"),
      threadId: source,
    });

    yield* moves.move(moveCommand(source, target), byYou);
    const original = yield* orchestrator.getThreadProjection(source);
    assert.notEqual(original.thread.archivedAt, null);
    assert.equal(original.thread.movedTo?.threadId, target);
    assert.equal(
      (yield* orchestrator.getThreadProjection(target)).thread.movedFrom?.threadId,
      source,
    );

    // Restored or not, it never works again: no turn, no pull request watch.
    yield* orchestrator.dispatch({
      type: "thread.unarchive",
      commandId: CommandId.make("archived-unarchive"),
      threadId: source,
    });
    const late = yield* Effect.exit(send(source, "one more", "start_immediately"));
    assert.isTrue(Exit.isFailure(late));
    assert.include(String(late), "moved to another project");
    const watch = yield* Effect.exit(
      orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("archived-watch"),
        threadId: source,
        host: "github.com",
        repository: "anton-abyzov/specwithcode",
        number: 439,
        watching: true,
      }),
    );
    assert.isTrue(Exit.isFailure(watch));
    assert.include(String(watch), "no longer watches pull requests");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a retry into a different project is refused instead of mislinking", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const source = ThreadId.make("thread:move-retarget");
    const target = ThreadId.make("thread:move-retarget-target");
    yield* createThread(source);
    yield* moves.move(moveCommand(source, target, { targetProjectId: otherProjectId }), byYou);

    const retry = yield* Effect.exit(moves.move(moveCommand(source, target), byYou));
    assert.isTrue(Exit.isFailure(retry));
    assert.include(String(retry), "already started into another project");
    const original = yield* orchestrator.getThreadProjection(source);
    assert.equal(original.thread.movedTo?.projectId, otherProjectId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("gives a No-project chat to the project as it is, still working", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const chat = ThreadId.make("thread:move-scratch-chat");
    yield* createThread(chat, scratchProjectId);
    yield* send(chat, "Lane C: implement 0951", "start_immediately");
    yield* send(chat, "also check the docs", "queue_after_active");
    const before = yield* orchestrator.getThreadProjection(chat);

    const result = yield* moves.move(
      moveCommand(chat, ThreadId.make("thread:move-scratch-unused"), {
        start: { messageId: MessageId.make("message:scratch-start"), text: "ignored" },
      }),
      byYou,
    );
    assert.equal(result.targetThreadId, chat);
    assert.equal(result.started, false);

    const after = yield* orchestrator.getThreadProjection(chat);
    assert.equal(after.thread.projectId, targetProjectId);
    // It now works with the project's access, from its next turn.
    assert.equal(after.thread.runtimeMode, "approval-required");
    assert.equal(after.thread.archivedAt, null);
    assert.equal(after.thread.movedTo ?? null, null);
    assert.equal(after.thread.worktreePath, before.thread.worktreePath);
    assert.equal(after.thread.listing, "project");
    assert.deepEqual(
      after.runs.map((run) => [run.id, run.status]),
      before.runs.map((run) => [run.id, run.status]),
    );
    assert.equal(after.messages.length, before.messages.length);
    assert.isTrue(after.runs.some((run) => liveStatuses.has(run.status)));
    assert.equal(
      yield* orchestrator.getThreadShell(ThreadId.make("thread:move-scratch-unused")),
      null,
    );

    // From now on it is an ordinary thread of that project.
    const repeat = yield* Effect.exit(
      moves.move(
        moveCommand(chat, ThreadId.make("thread:move-scratch-unused"), {
          commandId: CommandId.make("move-scratch-again"),
        }),
        byYou,
      ),
    );
    assert.include(String(repeat), "already in that project");
    const later = yield* Effect.exit(send(chat, "more", "queue_after_active"));
    assert.isTrue(Exit.isSuccess(later));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a repeated move of a chat finishes the access mode the first try left", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:adopt-interrupted");
    yield* createThread(threadId, scratchProjectId);
    const command = moveCommand(threadId, ThreadId.make("thread:adopt-interrupted-unused"));
    // The first try stopped after the thread changed project.
    yield* orchestrator.dispatch({
      type: "thread.project.adopt",
      commandId: CommandId.make(`${command.commandId}:adopt`),
      threadId,
      fromProjectId: scratchProjectId,
      projectId: targetProjectId,
      listing: "project",
    });
    yield* moves.move(command, byYou);
    const moved = (yield* orchestrator.getThreadProjection(threadId)).thread;
    assert.equal(moved.projectId, targetProjectId);
    assert.equal(moved.runtimeMode, "approval-required");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an in-place move that lost a race to another move is refused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const chat = ThreadId.make("thread:move-scratch-race");
    yield* createThread(chat, scratchProjectId);
    const adopt = (projectId: ProjectId, suffix: string) =>
      orchestrator.dispatch({
        type: "thread.project.adopt",
        commandId: CommandId.make(`adopt:${chat}:${suffix}`),
        threadId: chat,
        fromProjectId: scratchProjectId,
        projectId,
      });

    yield* adopt(targetProjectId, "first");
    // Both moves passed the Scratch check; the second must not move it out of a real project.
    const second = yield* Effect.exit(adopt(otherProjectId, "second"));
    assert.isTrue(Exit.isFailure(second));
    assert.include(String(second), "moved to another project");
    assert.equal((yield* orchestrator.getThreadProjection(chat)).thread.projectId, targetProjectId);

    // The same move again is a no-op.
    const again = yield* Effect.exit(adopt(targetProjectId, "again"));
    assert.isTrue(Exit.isSuccess(again));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses coordinators, agents, the same project and unavailable projects", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const plain = ThreadId.make("thread:move-refused");
    const coordinator = ThreadId.make(`project-coordinator:${sourceProjectId}`);
    yield* createThread(plain);
    yield* createThread(coordinator);
    const target = ThreadId.make("thread:move-refused-target");

    const refused = (command: ThreadMove.ThreadMoveCommand) =>
      moves.move(command, byYou).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
    assert.include(yield* refused(moveCommand(coordinator, target)), "coordinator stays");
    assert.include(
      yield* refused(moveCommand(plain, target, { createdBy: "agent" })),
      "Only you can move",
    );
    assert.include(
      yield* refused(moveCommand(plain, target, { targetProjectId: sourceProjectId })),
      "already in that project",
    );
    assert.include(
      yield* refused(moveCommand(plain, target, { targetProjectId: archivedProjectId })),
      "Resume or restore Old",
    );
    assert.include(
      yield* refused(
        moveCommand(plain, target, { targetProjectId: ProjectId.make("project:elsewhere") }),
      ),
      "not on this machine",
    );
    // Nothing was created or archived by a refused move.
    const shell = yield* orchestrator.getThreadShell(target);
    assert.equal(shell, null);
    const source = yield* orchestrator.getThreadProjection(plain);
    assert.equal(source.thread.archivedAt, null);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the personal assistant's topics in it and moves nothing into it", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const topic = ThreadId.make("thread:move-aide-topic");
    const plain = ThreadId.make("thread:move-into-aide");
    yield* createThread(topic, assistantProjectId);
    yield* createThread(plain);
    const refused = (command: ThreadMove.ThreadMoveCommand) =>
      moves.move(command, byYou).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
    assert.include(
      yield* refused(moveCommand(topic, ThreadId.make("thread:move-aide-topic-target"))),
      "Persi's topics stay private",
    );
    assert.include(
      yield* refused(
        moveCommand(plain, ThreadId.make("thread:move-into-aide-target"), {
          targetProjectId: assistantProjectId,
        }),
      ),
      "cannot move into Persi",
    );
    const kept = yield* orchestrator.getThreadProjection(topic);
    assert.equal(kept.thread.archivedAt, null);
    assert.equal(kept.thread.projectId, assistantProjectId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("only a person moves a thread into a project that runs in Full access", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const byCode = Effect.succeed<CardAnswerProvenance>({
      presence: "code",
      route: "fleet-window",
      machineLabel: "Machine A",
    });
    const chat = ThreadId.make("thread:move-full-chat");
    const plain = ThreadId.make("thread:move-full-plain");
    const plainTarget = ThreadId.make("thread:move-full-plain-target");
    yield* createThread(chat, scratchProjectId, "approval-required");
    yield* createThread(plain, sourceProjectId, "approval-required");
    const intoFull = { targetProjectId: otherProjectId };

    // Code is refused on both paths: the same chat adopted, and a fresh thread.
    for (const [threadId, target, projectId] of [
      [chat, ThreadId.make("thread:move-full-chat-unused"), scratchProjectId],
      [plain, plainTarget, sourceProjectId],
    ] as const) {
      const refused = yield* moves
        .move(moveCommand(threadId, target, intoFull), byCode)
        .pipe(Effect.flip);
      assert.include(refused.message, "Only you can turn on Full access here");
      assert.equal(yield* orchestrator.getThreadShell(target), null);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.thread.projectId, projectId);
      assert.equal(after.thread.runtimeMode, "approval-required");
      assert.equal(after.thread.archivedAt, null);
    }

    // Lowering stays open to code: a Full access thread moves into an approvals project.
    const lowered = ThreadId.make("thread:move-full-lowered");
    yield* createThread(lowered);
    const down = yield* moves.move(
      moveCommand(lowered, ThreadId.make("thread:move-full-lowered-target")),
      byCode,
    );
    assert.equal(
      (yield* orchestrator.getThreadProjection(down.targetThreadId)).thread.runtimeMode,
      "approval-required",
    );

    // The person moves both.
    yield* moves.move(
      moveCommand(chat, ThreadId.make("thread:move-full-chat-unused"), intoFull),
      byYou,
    );
    assert.equal((yield* orchestrator.getThreadProjection(chat)).thread.runtimeMode, "full-access");
    const moved = yield* moves.move(moveCommand(plain, plainTarget, intoFull), byYou);
    assert.equal(
      (yield* orchestrator.getThreadProjection(moved.targetThreadId)).thread.runtimeMode,
      "full-access",
    );
  }).pipe(Effect.provide(layerTest)),
);

const toChats = (threadId: ThreadId, suffix = "first"): ThreadMove.ThreadMoveToChatsCommand => ({
  type: "thread.move-to-chats",
  commandId: CommandId.make(`to-chats:${threadId}:${suffix}`),
  threadId,
});

const stop = (threadId: ThreadId) =>
  Effect.gen(function* () {
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`stop:${threadId}`),
      threadId,
    });
  });

/** Delegates one task from the thread's first run and returns the child's id. */
const delegate = (parentThreadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${parentThreadId}`),
      parentThreadId,
      parentRunId: run.id,
      parentNodeId: run.rootNodeId!,
      task: "child audit",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    return (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!.childThreadId!;
  });

it.effect("takes a thread and its helpers to Chats as they are, and back to the same project", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:to-chats");
    yield* createThread(threadId);
    yield* send(threadId, "Audit EasyChamp", "start_immediately");
    const child = yield* delegate(threadId);
    yield* stop(threadId);
    yield* stop(child);
    const before = yield* orchestrator.getThreadProjection(threadId);

    yield* moves.moveToChats(toChats(threadId), byYou);
    const chat = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(chat.thread.projectId, scratchProjectId);
    assert.equal(chat.thread.listing, "chats");
    assert.equal(chat.thread.archivedAt, null);
    assert.equal(chat.thread.runtimeMode, before.thread.runtimeMode);
    assert.deepEqual(chat.thread.modelSelection, before.thread.modelSelection);
    // It goes on in the project folder, not in the folder every chat shares.
    assert.equal(chat.thread.worktreePath, "/repos/specweave");
    assert.deepEqual(chat.thread.leftProject, {
      projectId: sourceProjectId,
      pinnedFolder: "/repos/specweave",
      additionalFolders: [],
      repositoryIds: [],
    });
    assert.deepEqual(
      chat.runs.map((run) => [run.id, run.status]),
      before.runs.map((run) => [run.id, run.status]),
    );
    assert.equal(chat.messages.length, before.messages.length);
    assert.equal((yield* orchestrator.getThreadShell(threadId))?.listing, "chats");
    // The same command again, after a lost answer, repeats nothing and refuses nothing.
    yield* moves.moveToChats(toChats(threadId), byYou);
    // Its folder cannot be cleared: all chats would share the next one.
    const cleared = yield* orchestrator
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("clear-folder"),
        threadId,
        worktreePath: null,
      })
      .pipe(Effect.flip);
    assert.include(String((cleared as { cause?: unknown }).cause), "works in the folder it had");
    // A helper goes back only with its thread.
    const alone = yield* moves
      .move(
        moveCommand(child, ThreadId.make("thread:to-chats-alone"), {
          targetProjectId: sourceProjectId,
        }),
        byYou,
      )
      .pipe(Effect.flip);
    assert.include(alone.message, "Move that thread instead");
    const helper = (yield* orchestrator.getThreadProjection(child)).thread;
    assert.equal(helper.projectId, scratchProjectId);
    assert.equal(helper.worktreePath, "/repos/specweave");
    assert.equal(helper.listing ?? null, null);

    const back = yield* moves.move(
      moveCommand(threadId, ThreadId.make("thread:to-chats-unused"), {
        targetProjectId: sourceProjectId,
      }),
      byYou,
    );
    assert.equal(back.targetThreadId, threadId);
    const returned = (yield* orchestrator.getThreadProjection(threadId)).thread;
    assert.equal(returned.projectId, sourceProjectId);
    assert.equal(returned.listing, "project");
    assert.equal(returned.worktreePath, null);
    assert.equal(returned.leftProject ?? null, null);
    const helperBack = (yield* orchestrator.getThreadProjection(child)).thread;
    assert.equal(helperBack.projectId, sourceProjectId);
    assert.equal(helperBack.worktreePath, null);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a helper in the project folder when its thread has a worktree", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:chats-worktree");
    yield* createThread(threadId);
    yield* send(threadId, "work", "start_immediately");
    const child = yield* delegate(threadId);
    yield* stop(threadId);
    yield* stop(child);
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("to-worktree"),
      threadId,
      worktreePath: "/worktrees/one",
    });
    const pathOf = (id: ThreadId) =>
      orchestrator.getThreadProjection(id).pipe(Effect.map(({ thread }) => thread.worktreePath));
    // The adopt itself refuses to send a member without a folder among all chats.
    const unpinned = yield* orchestrator
      .dispatch({
        type: "thread.project.adopt",
        commandId: CommandId.make("adopt-unpinned"),
        threadId,
        fromProjectId: sourceProjectId,
        projectId: scratchProjectId,
        leftProject: {
          projectId: sourceProjectId,
          pinnedFolder: null,
          additionalFolders: [],
          repositoryIds: [],
        },
      })
      .pipe(Effect.flip);
    assert.include(String((unpinned as { cause?: unknown }).cause), "works in the folder it had");

    yield* moves.moveToChats(toChats(threadId), byYou);
    assert.equal(yield* pathOf(threadId), "/worktrees/one");
    assert.equal(yield* pathOf(child), "/repos/specweave");
    yield* moves.move(
      moveCommand(threadId, ThreadId.make("thread:chats-worktree-unused"), {
        targetProjectId: sourceProjectId,
      }),
      byYou,
    );
    assert.equal(yield* pathOf(threadId), "/worktrees/one");
    assert.equal(yield* pathOf(child), null);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a repeated move leaves an access mode chosen since alone", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:adopt-then-mode");
    // It has the project's access already, so the move itself changes nothing there.
    yield* createThread(threadId, scratchProjectId, "approval-required");
    const command = moveCommand(threadId, ThreadId.make("thread:adopt-then-mode-unused"));
    yield* moves.move(command, byYou);
    yield* orchestrator.dispatch({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make("mode-since"),
      threadId,
      runtimeMode: "full-access",
      raisedBy: yield* byYou,
    });
    yield* moves.move(command, byYou);
    const moved = (yield* orchestrator.getThreadProjection(threadId)).thread;
    assert.equal(moved.runtimeMode, "full-access");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a chat that came out of one project starts fresh in another", () =>
  Effect.gen(function* () {
    const moves = yield* ThreadMove.ThreadMoveService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:chats-then-other");
    const fresh = ThreadId.make("thread:chats-then-other-target");
    yield* createThread(threadId);
    yield* send(threadId, "private to specweave", "start_immediately");
    yield* stop(threadId);
    yield* moves.moveToChats(toChats(threadId), byYou);

    const result = yield* moves.move(moveCommand(threadId, fresh, { listing: "chats" }), byYou);
    assert.equal(result.targetThreadId, fresh);
    const target = yield* orchestrator.getThreadProjection(fresh);
    assert.equal(target.thread.projectId, targetProjectId);
    assert.equal(target.messages.length, 0);
    assert.equal(target.thread.worktreePath, null);
    assert.equal(target.thread.listing, "chats");
    const source = (yield* orchestrator.getThreadProjection(threadId)).thread;
    assert.equal(source.projectId, scratchProjectId);
    assert.equal(source.movedTo?.threadId, fresh);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "refuses to take a working, routine-fed, helper or coordinator thread out of a project",
  () =>
    Effect.gen(function* () {
      const moves = yield* ThreadMove.ThreadMoveService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const refused = (threadId: ThreadId, suffix?: string) =>
        moves.moveToChats(toChats(threadId, suffix), byYou).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );
      const threadId = ThreadId.make("thread:chats-refused");
      const coordinator = ThreadId.make(`project-coordinator:${sourceProjectId}`);
      const topic = ThreadId.make("thread:chats-refused-topic");
      yield* createThread(threadId);
      yield* createThread(coordinator);
      yield* createThread(topic, assistantProjectId);
      yield* send(threadId, "work", "start_immediately");
      const child = yield* delegate(threadId);

      assert.include(yield* refused(threadId, "working"), "This thread is still working");
      yield* stop(threadId);
      assert.include(
        yield* refused(threadId, "helper"),
        "A helper of this thread is still working",
      );
      yield* stop(child);
      assert.include(yield* refused(child), "Move that thread instead");
      const restart = (id: ThreadId) =>
        moves.move(moveCommand(id, ThreadId.make(`${id}:restarted`)), byYou).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );
      assert.include(yield* restart(child), "Move that thread instead");
      assert.include(yield* refused(coordinator), "coordinator stays");
      assert.include(yield* refused(topic), "topics stay private");
      const agent = yield* moves
        .moveToChats(
          toChats(threadId, "agent"),
          Effect.succeed({ presence: "code", route: "mcp-client" }),
        )
        .pipe(Effect.flip);
      assert.include(agent.message, "Only you can move a thread");

      yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
        task_id: "routine-1",
        title: "Morning audit",
        prompt: "audit",
        enabled: 1,
        schedule_json: "{}",
        project_id: sourceProjectId,
        thread_id: threadId,
        workspace_strategy_json: "{}",
        model_selection_json: "{}",
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_by: "user",
        creation_source: "web",
        created_at: "2026-10-01T00:00:00.000Z",
        updated_at: "2026-10-01T00:00:00.000Z",
        last_run_status: "never",
        run_count: 0,
      })}`;
      assert.include(
        yield* refused(threadId, "routine"),
        '"Morning audit" is a routine that posts',
      );
      // A restart in another project would leave the routine posting to an archived thread.
      assert.include(yield* restart(threadId), "Morning audit");
      const kept = (yield* orchestrator.getThreadProjection(threadId)).thread;
      assert.equal(kept.projectId, sourceProjectId);
      assert.equal(kept.worktreePath, null);

      // One that posts to a helper would be cut off as well.
      yield* sql`UPDATE scheduled_tasks SET thread_id = ${child}`;
      assert.include(yield* refused(threadId, "helper-routine"), "Morning audit");

      yield* sql`UPDATE scheduled_tasks SET enabled = 0`;
      yield* moves.moveToChats(toChats(threadId, "idle"), byYou);
      assert.include(yield* refused(threadId, "again"), "already in Chats");
    }).pipe(Effect.provide(layerTest)),
);
