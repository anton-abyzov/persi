// @effect-diagnostics nodeBuiltinImport:off -- project folders and links on a real disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { expect, it, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  GitCommandError,
  MessageId,
  RuntimeRequestId,
  TurnItemId,
  EnvironmentId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  ProjectId,
  ProjectEnvironmentError,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  OrchestrationV2DomainEvent,
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
} from "@specweave-studio/contracts";
import { TEAM_RULES_NONE } from "@specweave-studio/shared/teamRules";
import { symlinksSupported } from "@specweave-studio/shared/testing/symlinks";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "@specweave-studio/effect-acp/errors";

import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import type { ProviderAdapterV2TurnInput } from "./ProviderAdapter.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectContextDelivery from "../project/ProjectContextDelivery.ts";
import { managedProjectWorkspace } from "../project/ProjectRuntimeRoot.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "./IdAllocator.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  ProviderAdapterEventStreamError,
  ProviderAdapterOpenSessionError,
  ProviderAdapterTurnStartError,
} from "./ProviderAdapter.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import {
  importedSessionToFork,
  importHistoryHeldByFork,
  importHistoryInSession,
  settleImportFork,
} from "./importedSessionFork.ts";
import { missingWorktreeBranchMessage } from "./missingWorktreeFreshStart.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import { LEGACY_LISTENING_NOTES, spokenTurnNote } from "./spokenTurnNote.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { TeamRules, teamRulesOf } from "../teamRules/TeamRules.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

it("does not commit running state when inherited background routing cannot be read", async () => {
  const threadId = ThreadId.make("thread_provider_turn_start_projection_failure");
  const runId = RunId.make("run_provider_turn_start_projection_failure");
  const attemptId = RunAttemptId.make("attempt_provider_turn_start_projection_failure");
  const rootNodeId = NodeId.make("node_provider_turn_start_projection_failure");
  const providerThreadId = ProviderThreadId.make(
    "provider_thread_provider_turn_start_projection_failure",
  );
  const providerSessionId = ProviderSessionId.make(
    "provider_session_provider_turn_start_projection_failure",
  );
  const messageId = MessageId.make("message_provider_turn_start_projection_failure");
  const checkpointScopeId = CheckpointScopeId.make(
    "checkpoint_scope_provider_turn_start_projection_failure",
  );
  const projection = {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project_provider_turn_start_projection_failure"),
      branch: "feature/restore",
      worktreePath: "/tmp/missing-provider-turn-start-worktree",
    },
    runs: [
      {
        id: runId,
        status: "starting",
        rootNodeId,
        activeAttemptId: attemptId,
        providerThreadId,
        userMessageId: messageId,
        ordinal: 2,
      },
    ],
    nodes: [{ id: rootNodeId, checkpointScopeId }],
    attempts: [{ id: attemptId }],
    providerThreads: [{ id: providerThreadId, providerSessionId }],
    messages: [{ id: messageId, text: "Continue", attachments: [] }],
    checkpointScopes: [{ id: checkpointScopeId }],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  let projectionReadCount = 0;
  const writeIfRunCurrent = vi.fn(() =>
    Effect.succeed({ committed: true, storedEvents: [] } as never),
  );
  const startRootRun = vi.fn(() => Effect.void);
  const pruneWorktrees = vi.fn(() => Effect.void);
  const createWorktree = vi.fn(() => Effect.succeed({} as never));
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(NodePath.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerConfig.ServerConfig, {
          baseDir: "/tmp/provider-turn-start-data",
        } as never),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent }),
        IdAllocator.layer,
        Layer.succeed(FileSystem.FileSystem, { exists: () => Effect.succeed(false) } as never),
        Layer.mock(GitWorkflow.GitWorkflowService)({ pruneWorktrees, createWorktree }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeed(
              Option.some({ workspaceRoot: "/tmp/provider-turn-start-project" } as never),
            ),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () => Effect.succeed(null),
          getTurnStartContext: () => {
            projectionReadCount += 1;
            return Effect.succeed({
              ...projection,
              hasConversation: projection.messages.some(
                (m) =>
                  m.role === "user" &&
                  (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
              ),
            });
          },
          getRuntimeRecoveryProjection: () => {
            projectionReadCount += 1;
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId,
                cause: "simulated inherited-background projection failure",
              }),
            );
          },
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({ startRootRun }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
      ),
    ),
  );

  await Effect.gen(function* () {
    const error = yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2)
      .start({ threadId, runId })
      .pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(projectionReadCount).toBe(2);
    expect(pruneWorktrees).toHaveBeenCalledWith({ cwd: "/tmp/provider-turn-start-project" });
    expect(createWorktree).toHaveBeenCalledWith({
      cwd: "/tmp/provider-turn-start-project",
      refName: "feature/restore",
      path: "/tmp/missing-provider-turn-start-worktree",
    });
    expect(writeIfRunCurrent).not.toHaveBeenCalled();
    expect(startRootRun).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

function deletedBranchHarness(
  worktreePath: string | null,
  options: {
    /** Extra FileSystem methods; `exists` defaults to false for every path. */
    readonly fileSystem?: Record<string, unknown>;
    /** Repositories that have the branch; every other one reports invalid_reference. */
    readonly branchIn?: ReadonlyArray<string>;
    /** Git's refusal in every repository instead of invalid_reference. */
    readonly createFailure?: GitCommandError;
    /** The thread's branch; a renamed one by default. */
    readonly branch?: string;
    /** The project's folder; `/tmp/provider-turn-start-project` when not given. */
    readonly workspaceRoot?: string;
    /** Earlier runs of the thread, before this one. */
    readonly priorRuns?: ReadonlyArray<{ readonly startedAt: DateTime.Utc | null }>;
    /** The provider thread's native session. */
    readonly nativeThreadRef?: unknown;
    /** The project's former folders, as its history lists them, newest first. */
    readonly formerRoots?: ReadonlyArray<string>;
    /** Git's refusal when a folder is made on a new branch. */
    readonly freshFailure?: GitCommandError;
    /** Whether the caller will retry a failed start; true by default. */
    readonly willRetry?: boolean;
    /** When given, recovery succeeds and providerSessions.open fails with this cause. */
    readonly openFailure?: ProviderWorkspaceMissingError;
  } = {},
) {
  const threadId = ThreadId.make("thread_provider_turn_start_branch_missing");
  const runId = RunId.make("run_provider_turn_start_branch_missing");
  const attemptId = RunAttemptId.make("attempt_provider_turn_start_branch_missing");
  const rootNodeId = NodeId.make("node_provider_turn_start_branch_missing");
  const providerThreadId = ProviderThreadId.make("provider_thread_branch_missing");
  const providerSessionId = ProviderSessionId.make("provider_session_branch_missing");
  const messageId = MessageId.make("message_provider_turn_start_branch_missing");
  const checkpointScopeId = CheckpointScopeId.make("checkpoint_scope_branch_missing");
  const projection = {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project_provider_turn_start_branch_missing"),
      branch: options.branch ?? "ops/nr-repair-20261019",
      worktreePath,
      forkedFrom: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    },
    runs: [
      ...(options.priorRuns ?? []).map((prior, index) => ({
        id: RunId.make(`run_provider_turn_start_branch_missing_prior_${index}`),
        status: "failed",
        startedAt: prior.startedAt,
        rootNodeId: null,
        activeAttemptId: null,
        providerThreadId,
        userMessageId: messageId,
        ordinal: index + 1,
      })),
      {
        id: runId,
        status: "starting",
        rootNodeId,
        activeAttemptId: attemptId,
        providerThreadId,
        userMessageId: messageId,
        ordinal: 9,
      },
    ],
    nodes: [{ id: rootNodeId, checkpointScopeId }],
    attempts: [{ id: attemptId }],
    providerThreads: [
      {
        id: providerThreadId,
        providerSessionId,
        nativeThreadRef: options.nativeThreadRef ?? null,
      },
    ],
    messages: [{ id: messageId, role: "user", text: "complete the job!", attachments: [] }],
    checkpointScopes: [{ id: checkpointScopeId }],
    providerSessions: [],
    subagents: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const writeIfRunCurrent = vi.fn((_input: { readonly events: ReadonlyArray<unknown> }) =>
    Effect.succeed({ committed: true, storedEvents: [] } as never),
  );
  const startRootRun = vi.fn(() => Effect.void);
  const open = vi.fn(() =>
    options.openFailure !== undefined
      ? Effect.fail(
          new ProviderSessionManager.ProviderSessionOpenError({
            instanceId: ProviderInstanceId.make("codex-personal"),
            providerSessionId,
            cause: options.openFailure,
          }),
        )
      : Effect.die("a provider session must not open"),
  );
  // Read only once the start is past the folder step.
  const recoveryRead = vi.fn(() =>
    options.openFailure !== undefined
      ? Effect.succeed({ ...projection, hasConversation: true })
      : Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: "the start continued past the worktree check",
          }),
        ),
  );
  const createWorktree = vi.fn(
    (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly newRefName?: string | undefined;
      readonly path: string | null;
    }) =>
      input.newRefName !== undefined
        ? options.freshFailure === undefined
          ? Effect.succeed({} as never)
          : Effect.fail(options.freshFailure)
        : options.branchIn?.includes(input.cwd)
          ? Effect.succeed({} as never)
          : Effect.fail(
              options.createFailure ??
                new GitCommandError({
                  operation: "GitVcsDriver.createWorktree",
                  command: "git",
                  cwd: input.cwd,
                  reason: "invalid_reference",
                  detail:
                    "git worktree add failed: fatal: invalid reference: ops/nr-repair-20261019",
                }),
            ),
  );
  const pruneWorktrees = vi.fn((_input: { readonly cwd: string }) => Effect.void);
  const layer = ProviderTurnStart.layer.pipe(
    // The fixture paths are POSIX; Windows path rules would rewrite them.
    Layer.provide(NodePath.layerPosix),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerConfig.ServerConfig, {
          baseDir: "/tmp/provider-turn-start-data",
        } as never),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent }),
        IdAllocator.layer,
        Layer.succeed(FileSystem.FileSystem, {
          exists: () => Effect.succeed(false),
          ...options.fileSystem,
        } as never),
        Layer.mock(GitWorkflow.GitWorkflowService)({
          pruneWorktrees,
          createWorktree,
          // The project has `main` checked out and no branch with the thread's name.
          hasCommit: (input: { readonly refName: string }) =>
            Effect.succeed(input.refName === "refs/heads/main"),
          localStatus: () => Effect.succeed({ refName: "main" } as never),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeed(
              Option.some({
                workspaceRoot: options.workspaceRoot ?? "/tmp/provider-turn-start-project",
              } as never),
            ),
        }),
        // The project's event history, read for its former folders.
        Layer.succeed(SqlClient.SqlClient, (() =>
          Effect.succeed(
            (options.formerRoots ?? []).map((root) => ({ root })),
          )) as unknown as SqlClient.SqlClient),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () => Effect.succeed(null),
          getTurnStartContext: () => Effect.succeed({ ...projection, hasConversation: true }),
          getRuntimeRecoveryProjection: recoveryRead,
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ open }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({ startRootRun }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)(
          options.openFailure !== undefined
            ? {
                resolve: () =>
                  Effect.succeed({
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    cwd: null,
                  } as never),
              }
            : {},
        ),
      ),
    ),
  );

  const start = ProviderTurnStart.ProviderTurnStartServiceV2.pipe(
    // willRetry: a settled start does not fail, because a retry cannot succeed.
    Effect.flatMap((service) =>
      service.start({ threadId, runId, willRetry: options.willRetry ?? true }),
    ),
    Effect.provide(layer),
  );
  return {
    start,
    createWorktree,
    pruneWorktrees,
    open,
    startRootRun,
    writeIfRunCurrent,
    recoveryRead,
  };
}

const earlierStart = DateTime.makeUnsafe("2026-12-19T10:00:00Z");

const notFound = (method: string, target: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method,
    pathOrDescriptor: target,
  });

/** Folders next to the missing one: `<worktrees>/studio/other` belongs to /tmp/repos/studio. */
const siblingCheckoutFileSystem = {
  exists: (target: string) => Effect.succeed(target === "/tmp/repos/studio/.git"),
  readDirectory: (directory: string) =>
    Effect.succeed(directory === "/tmp/worktrees/studio" ? ["other"] : []),
  stat: (target: string) =>
    target === "/tmp/worktrees/studio/other/.git"
      ? Effect.succeed({ type: "File" })
      : Effect.fail(notFound("stat", target)),
  readFileString: (target: string) =>
    target === "/tmp/worktrees/studio/other/.git"
      ? Effect.succeed("gitdir: /tmp/repos/studio/.git/worktrees/other\n")
      : Effect.fail(notFound("readFileString", target)),
};

it("recreates a folder that belongs to the repository of the checkouts next to it", async () => {
  const worktreePath = "/tmp/worktrees/studio/ops-nr-repair-20261019";
  const { start, createWorktree, pruneWorktrees, writeIfRunCurrent } = deletedBranchHarness(
    worktreePath,
    { fileSystem: siblingCheckoutFileSystem, branchIn: ["/tmp/repos/studio"] },
  );
  // The harness fails the start right after the worktree step, before a session opens.
  const error = await Effect.runPromise(Effect.flip(start));

  expect(error._tag).toBe("ProviderTurnStartError");
  expect(pruneWorktrees).toHaveBeenCalledWith({ cwd: "/tmp/repos/studio" });
  expect(createWorktree).toHaveBeenCalledTimes(1);
  expect(createWorktree).toHaveBeenCalledWith({
    cwd: "/tmp/repos/studio",
    refName: "ops/nr-repair-20261019",
    path: worktreePath,
  });
  expect(writeIfRunCurrent).not.toHaveBeenCalled();
});

it("checks and restores the folder only after a cleanup removal holding its lease ends", async () => {
  // The folder sits behind a symlinked parent; the sweep leases the real path.
  const worktreePath = "/tmp/linked/ops-nr-repair-20261019";
  const exists = vi.fn((target: string) => Effect.succeed(target === "/tmp/linked"));
  const { start, createWorktree, pruneWorktrees } = deletedBranchHarness(worktreePath, {
    fileSystem: {
      exists,
      realPath: (target: string) => Effect.succeed(target === "/tmp/linked" ? "/tmp/real" : target),
      readDirectory: () => Effect.succeed([]),
    },
    branchIn: ["/tmp/provider-turn-start-project"],
  });
  await Effect.gen(function* () {
    const acquired = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const removal = yield* withWorkspaceLease(
      "/tmp/real/ops-nr-repair-20261019",
      Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(acquired);
    const turn = yield* start.pipe(Effect.exit, Effect.forkChild);
    for (let index = 0; index < 50; index++) yield* Effect.yieldNow;
    // Reading the real path to pick the lease may touch the folder; restoring may not.
    expect(pruneWorktrees).not.toHaveBeenCalled();
    expect(createWorktree).not.toHaveBeenCalled();
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(removal);
    yield* Fiber.join(turn);
    expect(exists).toHaveBeenCalledWith(worktreePath);
    expect(createWorktree).toHaveBeenCalledWith({
      cwd: "/tmp/provider-turn-start-project",
      refName: "ops/nr-repair-20261019",
      path: worktreePath,
    });
  }).pipe(Effect.runPromise);
});

it("tries the next repository when the project repository lacks the branch", async () => {
  const worktreePath = "/tmp/worktrees/x/ops-nr-repair-20261019";
  // The project's sibling named like the folder's parent: /tmp/x.
  const { start, createWorktree, writeIfRunCurrent } = deletedBranchHarness(worktreePath, {
    fileSystem: { exists: (target: string) => Effect.succeed(target === "/tmp/x") },
    branchIn: ["/tmp/x"],
  });
  const error = await Effect.runPromise(Effect.flip(start));

  expect(error._tag).toBe("ProviderTurnStartError");
  expect(createWorktree.mock.calls.map(([input]) => input.cwd)).toEqual([
    "/tmp/provider-turn-start-project",
    "/tmp/x",
  ]);
  expect(writeIfRunCurrent).not.toHaveBeenCalled();
});

it("settles a deleted branch in the sibling repository that owns the folder", async () => {
  const worktreePath = "/tmp/worktrees/studio/ops-nr-repair-20261019";
  // A thread that already ran: its folder is never remade on a fresh branch.
  const { start, createWorktree, open, writeIfRunCurrent } = deletedBranchHarness(worktreePath, {
    fileSystem: siblingCheckoutFileSystem,
    priorRuns: [{ startedAt: earlierStart }],
  });
  await Effect.runPromise(start);

  expect(createWorktree.mock.calls.map(([input]) => input.cwd)).toEqual([
    "/tmp/repos/studio",
    "/tmp/provider-turn-start-project",
  ]);
  expect(open).not.toHaveBeenCalled();
  expect(writeIfRunCurrent).toHaveBeenCalledTimes(1);
  const events = writeIfRunCurrent.mock.calls[0]![0].events as ReadonlyArray<{
    readonly type: string;
    readonly payload: Record<string, unknown>;
  }>;
  expect(events.find((event) => event.type === "turn-item.updated")!.payload).toMatchObject({
    type: "error",
    failure: { code: "workspace_branch_missing", retryable: false },
  });
});

it("keeps the retries when git refuses for another reason, without trying further", async () => {
  const worktreePath = "/tmp/worktrees/studio/ops-nr-repair-20261019";
  const { start, createWorktree, open, writeIfRunCurrent } = deletedBranchHarness(worktreePath, {
    fileSystem: siblingCheckoutFileSystem,
    createFailure: new GitCommandError({
      operation: "GitVcsDriver.createWorktree",
      command: "git",
      cwd: "/tmp/repos/studio",
      detail: "git worktree add failed: fatal: Unable to create index.lock: File exists.",
    }),
  });
  const error = await Effect.runPromise(Effect.flip(start));

  // A lock may clear: no settle, so the caller retries the start.
  expect(error._tag).toBe("ProviderTurnStartError");
  expect(createWorktree.mock.calls.map(([input]) => input.cwd)).toEqual(["/tmp/repos/studio"]);
  expect(writeIfRunCurrent).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("settles once without opening a provider when the thread's branch was deleted", async () => {
  const worktreePath = "/tmp/worktrees/provider-turn-start-project/ops-nr-repair-20261019";
  // A thread that already ran: its folder is never remade on a fresh branch.
  const { start, createWorktree, open, startRootRun, writeIfRunCurrent } = deletedBranchHarness(
    worktreePath,
    { priorRuns: [{ startedAt: earlierStart }] },
  );
  await Effect.runPromise(start);

  expect(createWorktree).toHaveBeenCalledTimes(1);
  expect(open).not.toHaveBeenCalled();
  expect(startRootRun).not.toHaveBeenCalled();
  expect(writeIfRunCurrent).toHaveBeenCalledTimes(1);
  const events = writeIfRunCurrent.mock.calls[0]![0].events as ReadonlyArray<{
    readonly type: string;
    readonly payload: Record<string, unknown>;
  }>;
  const item = events.find((event) => event.type === "turn-item.updated")!.payload;
  expect(item).toMatchObject({
    type: "error",
    status: "failed",
    failure: {
      class: "validation_error",
      code: "workspace_branch_missing",
      retryable: false,
      message: missingWorktreeBranchMessage({
        worktreePath,
        branch: "ops/nr-repair-20261019",
        checkedRepositories: ["/tmp/provider-turn-start-project"],
        ownerRecord: null,
      }),
    },
  });
  expect(events.find((event) => event.type === "run.updated")!.payload).toMatchObject({
    status: "failed",
  });
});

it("does not call a nested repository's branch deleted when the project repo lacks it", async () => {
  // A thread launched in repositories/x keeps its worktree under <worktrees>/x;
  // recreating it from the umbrella repo reports invalid_reference falsely.
  const { start, writeIfRunCurrent, open } = deletedBranchHarness(
    "/tmp/worktrees/x/ops-nr-repair-20261019",
  );
  const error = await Effect.runPromise(Effect.flip(start));

  expect(error._tag).toBe("ProviderTurnStartError");
  expect(writeIfRunCurrent).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

/** A temporary branch Persi named, and its folder in the project's own worktrees folder. */
const freshBranch = "specweave-studio/0a1b2c3d";
const freshWorktreePath = "/tmp/worktrees/provider-turn-start-project/specweave-studio-0a1b2c3d";

function settledFailure(
  writeIfRunCurrent: ReturnType<typeof deletedBranchHarness>["writeIfRunCurrent"],
) {
  expect(writeIfRunCurrent).toHaveBeenCalledTimes(1);
  const events = writeIfRunCurrent.mock.calls[0]![0].events as ReadonlyArray<{
    readonly type: string;
    readonly payload: Record<string, unknown>;
  }>;
  return events.find((event) => event.type === "turn-item.updated")!.payload as {
    readonly failure: { readonly code: string; readonly message: string };
  };
}

it("starts a thread that never ran on a fresh branch when its branch is nowhere", async () => {
  const { start, createWorktree, open, writeIfRunCurrent, recoveryRead } = deletedBranchHarness(
    freshWorktreePath,
    { branch: freshBranch, priorRuns: [{ startedAt: null }] },
  );
  const error = await Effect.runPromise(Effect.flip(start));

  expect(error._tag).toBe("ProviderTurnStartError");
  expect(createWorktree).toHaveBeenLastCalledWith(
    expect.objectContaining({
      cwd: "/tmp/provider-turn-start-project",
      newRefName: freshBranch,
      baseRefName: "main",
      path: freshWorktreePath,
    }),
  );
  expect(writeIfRunCurrent).not.toHaveBeenCalled();
  // The start went on past the folder step.
  expect(recoveryRead).toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("keeps the refusal for a thread with a run that started", async () => {
  const { start, createWorktree, writeIfRunCurrent } = deletedBranchHarness(freshWorktreePath, {
    branch: freshBranch,
    priorRuns: [{ startedAt: earlierStart }],
  });
  await Effect.runPromise(start);

  expect(createWorktree.mock.calls.some(([input]) => input.newRefName !== undefined)).toBe(false);
  expect(settledFailure(writeIfRunCurrent).failure.code).toBe("workspace_branch_missing");
});

it("keeps the refusal for a branch someone renamed", async () => {
  const { start, createWorktree, writeIfRunCurrent } = deletedBranchHarness(
    "/tmp/worktrees/provider-turn-start-project/feature-login",
    { branch: "feature/login" },
  );
  await Effect.runPromise(start);

  expect(createWorktree.mock.calls.some(([input]) => input.newRefName !== undefined)).toBe(false);
  expect(settledFailure(writeIfRunCurrent).failure.code).toBe("workspace_branch_missing");
});

it("keeps the refusal for a thread whose provider holds a session", async () => {
  const { start, createWorktree, writeIfRunCurrent } = deletedBranchHarness(freshWorktreePath, {
    branch: freshBranch,
    nativeThreadRef: { driver: "codex", nativeId: "native-1", strength: "strong" },
  });
  await Effect.runPromise(start);

  expect(createWorktree.mock.calls.some(([input]) => input.newRefName !== undefined)).toBe(false);
  expect(settledFailure(writeIfRunCurrent).failure.code).toBe("workspace_branch_missing");
});

it("keeps the refusal when the fresh folder can't be made", async () => {
  // On the final attempt, settle instead of retrying again.
  const { start, createWorktree, writeIfRunCurrent } = deletedBranchHarness(freshWorktreePath, {
    branch: freshBranch,
    willRetry: false,
    freshFailure: new GitCommandError({
      operation: "GitVcsDriver.createWorktree",
      command: "git",
      cwd: "/tmp/provider-turn-start-project",
      detail: "git worktree add failed: fatal: could not create directory",
    }),
  });
  await Effect.runPromise(start);

  expect(createWorktree).toHaveBeenLastCalledWith(
    expect.objectContaining({ newRefName: freshBranch }),
  );
  const { failure } = settledFailure(writeIfRunCurrent);
  expect(failure.code).toBe("workspace_branch_missing");
  expect(failure.message).toContain("/tmp/provider-turn-start-project");
});

it("keeps the retries when making the fresh folder fails while retries remain", async () => {
  const missingFolder = new ProviderWorkspaceMissingError({
    threadId: "thread_provider_turn_start_branch_missing",
    cwd: freshWorktreePath,
  });
  const { start, createWorktree, open, writeIfRunCurrent, recoveryRead } = deletedBranchHarness(
    freshWorktreePath,
    {
      branch: freshBranch,
      willRetry: true,
      openFailure: missingFolder,
      freshFailure: new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git",
        cwd: "/tmp/provider-turn-start-project",
        detail: "git worktree add failed: fatal: Unable to create index.lock: File exists.",
      }),
    },
  );
  const error = await Effect.runPromise(Effect.flip(start));

  // A lock may clear: neither restore nor the missing-folder guard settles while retries remain.
  expect(error._tag).toBe("ProviderTurnStartError");
  expect(error.cause).toMatchObject({
    _tag: "ProviderSessionOpenError",
    cause: missingFolder,
  });
  expect(createWorktree).toHaveBeenLastCalledWith(
    expect.objectContaining({ newRefName: freshBranch }),
  );
  expect(writeIfRunCurrent).not.toHaveBeenCalled();
  expect(recoveryRead).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
});

it("restores the folder from the project's former folder before starting fresh", async () => {
  const worktreePath = "/tmp/worktrees/x/specweave-studio-0a1b2c3d";
  const { start, createWorktree, writeIfRunCurrent, recoveryRead } = deletedBranchHarness(
    worktreePath,
    {
      branch: freshBranch,
      formerRoots: ["/tmp/old/x"],
      fileSystem: { exists: (target: string) => Effect.succeed(target === "/tmp/old/x") },
      branchIn: ["/tmp/old/x"],
    },
  );
  const error = await Effect.runPromise(Effect.flip(start));

  expect(error._tag).toBe("ProviderTurnStartError");
  expect(createWorktree.mock.calls.map(([input]) => input)).toEqual([
    { cwd: "/tmp/provider-turn-start-project", refName: freshBranch, path: worktreePath },
    { cwd: "/tmp/old/x", refName: freshBranch, path: worktreePath },
  ]);
  expect(writeIfRunCurrent).not.toHaveBeenCalled();
  expect(recoveryRead).toHaveBeenCalled();
});

it("keeps the retries when only a folder named like the parent lacks the branch", async () => {
  // /tmp/x is a guess by name: its answer does not make the folder owned, so
  // nothing settles and nothing is made on a fresh branch.
  const { start, createWorktree, writeIfRunCurrent, open } = deletedBranchHarness(
    "/tmp/worktrees/x/specweave-studio-0a1b2c3d",
    {
      branch: freshBranch,
      fileSystem: { exists: (target: string) => Effect.succeed(target === "/tmp/x") },
    },
  );
  const error = await Effect.runPromise(Effect.flip(start));

  expect(error._tag).toBe("ProviderTurnStartError");
  expect(createWorktree.mock.calls.map(([input]) => input.cwd)).toEqual([
    "/tmp/provider-turn-start-project",
    "/tmp/x",
  ]);
  expect(createWorktree.mock.calls.some(([input]) => input.newRefName !== undefined)).toBe(false);
  expect(writeIfRunCurrent).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

/** A folder's owner record naming `repository`, and which other paths exist. */
const ownerRecordFileSystem = (
  worktreePath: string,
  repository: string,
  present: ReadonlyArray<string>,
) => {
  const record = `${worktreePath.slice(0, worktreePath.lastIndexOf("/"))}/.${worktreePath.slice(worktreePath.lastIndexOf("/") + 1)}.worktree-origin.json`;
  return {
    exists: (target: string) => Effect.succeed(target === record || present.includes(target)),
    readFileString: (target: string) =>
      target === record
        ? Effect.succeed(
            JSON.stringify({
              version: 1,
              repository,
              branch: freshBranch,
              createdAt: "2026-12-01T00:00:00.000Z",
            }),
          )
        : Effect.fail(notFound("readFileString", target)),
  };
};

it("starts fresh in the recorded repository inside the project, not the project folder", async () => {
  const worktreePath = "/tmp/worktrees/studio/specweave-studio-0a1b2c3d";
  const { start, createWorktree, writeIfRunCurrent, recoveryRead } = deletedBranchHarness(
    worktreePath,
    {
      branch: freshBranch,
      fileSystem: ownerRecordFileSystem(
        worktreePath,
        "/tmp/provider-turn-start-project/repositories/studio",
        ["/tmp/provider-turn-start-project/repositories/studio"],
      ),
    },
  );
  const error = await Effect.runPromise(Effect.flip(start));

  expect(error._tag).toBe("ProviderTurnStartError");
  expect(createWorktree.mock.calls.map(([input]) => input.cwd)).toEqual([
    "/tmp/provider-turn-start-project/repositories/studio",
    "/tmp/provider-turn-start-project/repositories/studio",
  ]);
  expect(createWorktree).toHaveBeenLastCalledWith(
    expect.objectContaining({ newRefName: freshBranch, path: worktreePath }),
  );
  expect(writeIfRunCurrent).not.toHaveBeenCalled();
  expect(recoveryRead).toHaveBeenCalled();
});

it("does not start fresh in a recorded repository outside the project", async () => {
  const worktreePath = "/tmp/worktrees/studio/specweave-studio-0a1b2c3d";
  const { start, createWorktree, writeIfRunCurrent } = deletedBranchHarness(worktreePath, {
    branch: freshBranch,
    fileSystem: ownerRecordFileSystem(worktreePath, "/tmp/repos/studio", ["/tmp/repos/studio"]),
  });
  await Effect.runPromise(start);

  expect(createWorktree.mock.calls.map(([input]) => input.cwd)).toEqual(["/tmp/repos/studio"]);
  expect(writeIfRunCurrent).toHaveBeenCalledTimes(1);
});

it("keeps the retries and tries no other clone when the recorded repository is unreachable", async () => {
  const { start, createWorktree, pruneWorktrees, writeIfRunCurrent, open } = deletedBranchHarness(
    freshWorktreePath,
    {
      branch: freshBranch,
      // The project has the branch, but the folder was made from a repository on another drive.
      branchIn: ["/tmp/provider-turn-start-project"],
      fileSystem: ownerRecordFileSystem(freshWorktreePath, "/Volumes/WorkDrive/studio", []),
    },
  );
  const error = await Effect.runPromise(Effect.flip(start));

  expect(error._tag).toBe("ProviderTurnStartError");
  expect(pruneWorktrees).not.toHaveBeenCalled();
  expect(createWorktree).not.toHaveBeenCalled();
  expect(writeIfRunCurrent).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("names every repository it checked and blames no one when it refuses", async () => {
  const worktreePath = "/tmp/worktrees/studio/ops-nr-repair-20261019";
  const { start, writeIfRunCurrent } = deletedBranchHarness(worktreePath, {
    fileSystem: siblingCheckoutFileSystem,
    priorRuns: [{ startedAt: earlierStart }],
  });
  await Effect.runPromise(start);

  const { message } = settledFailure(writeIfRunCurrent).failure;
  expect(message).toContain(worktreePath);
  expect(message).toContain("ops/nr-repair-20261019");
  expect(message).toContain("/tmp/repos/studio");
  expect(message).toContain("/tmp/provider-turn-start-project");
  expect(message).toContain("git -C /tmp/repos/studio branch ops/nr-repair-20261019 <commit>");
  expect(message).not.toContain("outside Persi");
  expect(message).not.toContain("no longer exists");
});

it("skips the folder check for a thread that runs in the project folder", async () => {
  // "Use the project folder" clears worktreePath after a branch-missing failure.
  const { start, createWorktree, pruneWorktrees, writeIfRunCurrent, recoveryRead } =
    deletedBranchHarness(null, { priorRuns: [{ startedAt: earlierStart }] });
  const error = await Effect.runPromise(Effect.flip(start));

  expect(error._tag).toBe("ProviderTurnStartError");
  expect(pruneWorktrees).not.toHaveBeenCalled();
  expect(createWorktree).not.toHaveBeenCalled();
  expect(writeIfRunCurrent).not.toHaveBeenCalled();
  expect(recoveryRead).toHaveBeenCalled();
});

it("never asks git for a worktree that would sit in the missing project folder", async () => {
  const parent = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/turn-start-missing-root-`);
  try {
    const root = `${parent}/studio-host`;
    const { start, createWorktree, pruneWorktrees, recoveryRead } = deletedBranchHarness(
      `${root}/.worktrees/release-notes`,
      { workspaceRoot: root, branchIn: [root] },
    );
    await Effect.runPromise(Effect.flip(start));

    expect(pruneWorktrees).not.toHaveBeenCalled();
    expect(createWorktree).not.toHaveBeenCalled();
    // The start went on, so the session open settles it as a missing thread folder.
    expect(recoveryRead).toHaveBeenCalled();
    expect(NodeFS.existsSync(root)).toBe(false);
  } finally {
    NodeFS.rmSync(parent, { recursive: true, force: true });
  }
});

/** The real runtime policy for a thread that runs in the folder of a stored project. */
const projectFolderPolicyLayer = (project: {
  readonly baseDir: string;
  readonly workspaceRoot: string;
  readonly coordinatorThreadId?: ThreadId;
}) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(Layer.succeed(ServerConfig.ServerConfig, { baseDir: project.baseDir } as never)),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: () =>
          Effect.succeed({
            driverKind: ProviderDriverKind.make("codex"),
            snapshot: { getSnapshot: Effect.succeed({}) },
          } as unknown as ProviderInstance),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: (projectId) =>
          Effect.succeed(
            Option.some({
              projectId,
              title: "Release notes",
              workspaceRoot: project.workspaceRoot,
              workspaceSettings: {
                ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
                ...(project.coordinatorThreadId === undefined
                  ? {}
                  : { coordinatorThreadId: project.coordinatorThreadId }),
              },
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              createdAt: "2026-12-24T00:00:00.000Z",
              updatedAt: "2026-12-24T00:00:00.000Z",
              deletedAt: null,
            }),
          ),
      }),
    ),
  );

function makeLocalCommandHarness(input: {
  readonly coordinator?: boolean;
  /** Real folders: the thread runs in this project's folder, under the real runtime policy. */
  readonly projectFolder?: { readonly baseDir: string; readonly workspaceRoot: string };
  readonly text: string;
  readonly previousNativeSession?: boolean;
  readonly previousMessages?: ReadonlyArray<string>;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  /** Opens the session, then fails loading its provider thread. */
  readonly ensureThreadFailure?: unknown;
  /**
   * Resumes a thread that has a native ref: resume fails, the fresh-thread
   * fallback succeeds, then reading history for its handoff fails.
   */
  readonly historyReadFailureAfterFallback?: unknown;
  /**
   * With `historyReadFailureAfterFallback`: resume would succeed, the native
   * session holds `usedTokens` of a 258,400 window and a handoff from another
   * provider waits for this run.
   */
  readonly nativeSessionUsedTokens?: number;
  readonly interruptOpen?: boolean;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly writeFailure?: unknown;
  /** Loads the thread and starts the run, then fails every later state read. */
  readonly failReadsAfterRunning?: boolean;
  /** Starts the root run without failing later state reads. */
  readonly startsRootRun?: boolean;
  readonly bindFolders?: boolean | "denied";
  readonly realCreditExecution?: boolean;
  readonly projectContext?: ProjectContextDelivery.ProjectContextDelivery["Service"];
  /** What the run's provider instance lists as slash commands. */
  readonly listedCommands?: ReadonlyArray<string>;
  /** The decision the thread's shell still reports as waiting on the person. */
  readonly reportedBlocker?: string;
  /** Shells of other threads the open decision links, by thread ID. */
  readonly linkedShells?: Readonly<Record<string, Partial<OrchestrationV2ThreadShell>>>;
}) {
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const threadId = ThreadId.make("thread-native-account-command");
  const runId = RunId.make("run-native-account-command");
  const rootNodeId = NodeId.make("root-native-account-command");
  const attemptId = RunAttemptId.make("attempt-native-account-command");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make("message-native-account-command");
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: { instanceId: newInstanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: newInstanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(input.projectFolder === undefined
        ? {}
        : {
            projectId: ProjectId.make("project-1"),
            title: "Release notes",
            providerInstanceId: newInstanceId,
            modelSelection: run.modelSelection,
            createdBy: "user",
            creationSource: "web",
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          }),
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  if ("historyReadFailureAfterFallback" in input) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId
          ? {
              ...candidate,
              nativeThreadRef,
              ...(input.nativeSessionUsedTokens === undefined
                ? {}
                : {
                    contextUsage: {
                      usedTokens: input.nativeSessionUsedTokens,
                      maxTokens: 258_400,
                    },
                  }),
            }
          : candidate,
      ),
      contextHandoffs:
        input.nativeSessionUsedTokens === undefined
          ? []
          : [
              {
                id: "handoff-gemini-to-codex" as never,
                transferId: null,
                threadId,
                targetRunId: runId,
                fromProviderThreadIds: [oldProviderThreadId],
                toProviderThreadId: providerThreadId,
                coveredRunOrdinals: { from: 1, to: 1 },
                strategy: "delta_since_target_last_seen",
                status: "ready",
                summaryMessageId: null,
                summaryText: "",
                createdAt: now,
                updatedAt: now,
              } as never,
            ],
    };
  }
  const events: Array<OrchestrationV2DomainEvent> = [];
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const resumeThread = vi.fn(() =>
    input.nativeSessionUsedTokens !== undefined
      ? Effect.succeed(projection.providerThreads.find((entry) => entry.id === providerThreadId)!)
      : Effect.fail(
          new ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: "native thread is gone",
          }),
        ),
  );
  const fallbackEnsureThread = vi.fn(
    (_input: {
      readonly existingProviderThread?: { readonly nativeThreadRef: unknown };
      readonly replacedNativeThreadRef?: { readonly nativeId: string } | null;
    }) => Effect.succeed(providerThread),
  );
  const resumeFallbackSession = {
    driver: providerThread.driver,
    resumeThread,
    ensureThread: fallbackEnsureThread,
  };
  const nativeStarts = vi.fn((_input: ProviderAdapterV2TurnInput) => Effect.void);
  const open = vi.fn(() =>
    input.interruptOpen === true
      ? Effect.interrupt
      : "historyReadFailureAfterFallback" in input
        ? Effect.succeed(resumeFallbackSession as never)
        : "ensureThreadFailure" in input
          ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
          : "openFailure" in input
            ? Effect.sync(() => {
                if (input.interruptRunBeforeOpenFailure === true) interruptRun();
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ProviderSessionManager.ProviderSessionOpenError({
                      instanceId: newInstanceId,
                      providerSessionId,
                      cause: input.openFailure,
                    }),
                  ),
                ),
              )
            : input.failReadsAfterRunning === true ||
                input.startsRootRun === true ||
                input.realCreditExecution === true
              ? Effect.succeed({
                  driver: providerThread.driver,
                  providerSession: {
                    id: providerSessionId,
                    driver: providerThread.driver,
                    providerInstanceId: newInstanceId,
                    status: "ready",
                    cwd: "/tmp/native-account-command",
                    model: null,
                    capabilities: CodexProviderCapabilitiesV2,
                    createdAt: now,
                    updatedAt: now,
                    lastError: null,
                  },
                  ensureThread: () => Effect.succeed(providerThread),
                  ...(input.bindFolders
                    ? {
                        bindProjectFolders: () =>
                          input.bindFolders === "denied"
                            ? Effect.fail(
                                new ProviderAdapterTurnStartError({
                                  driver: providerThread.driver,
                                  threadId,
                                  providerThreadId,
                                  runId,
                                  cause: new ProjectEnvironmentError({
                                    projectId: ProjectId.make("folder-project"),
                                    code: "unsupported_provider",
                                    detail: "Select a provider that supports these folders.",
                                  }),
                                }),
                              )
                            : Effect.succeed({
                                ...providerThread,
                                nativeThreadRef: {
                                  driver: providerThread.driver,
                                  nativeId: "bound-session",
                                  strength: "strong",
                                },
                              }),
                      }
                    : {}),
                  startTurn: nativeStarts,
                  subscribeEvents: Effect.succeed({ events: Stream.never, close: Effect.void }),
                } as never)
              : Effect.die("A local command must not open a native session."),
  );
  /** The folder each session was opened in. */
  const sessionFolders: Array<string | null> = [];
  const openSession: ProviderSessionManager.ProviderSessionManagerV2["Service"]["open"] = (
    opened,
  ) => {
    sessionFolders.push(opened.runtimePolicy.cwd);
    return (open as unknown as typeof openSession)(opened);
  };
  const startRootRun = vi.fn<
    (input: RunExecutionService.RunExecutionServiceV2StartRootRunInput) => Effect.Effect<void>
  >(() =>
    input.failReadsAfterRunning === true || input.startsRootRun === true
      ? Effect.void
      : Effect.die("A local command must not start a native turn."),
  );
  const storeReads = { recoveryProjection: 0, singleRun: 0 };
  const readHistory = vi.fn(() =>
    Effect.fail(
      new ProjectionStore.ProjectionStoreReadError({
        threadId,
        cause: input.historyReadFailureAfterFallback,
      }),
    ),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning === true &&
    projection.runs.find((candidate) => candidate.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "database unavailable" }),
        )
      : Effect.void,
  );
  const tryHandlePromptCommand = vi.fn(() =>
    input.logoutFailure === undefined
      ? // A harness that lists provider commands sends them on to the provider.
        Effect.succeed(input.listedCommands === undefined)
      : Effect.fail(
          new ProviderSetupError({
            instanceId: oldInstanceId,
            operation: "logout",
            detail: input.logoutFailure,
          }),
        ),
  );
  const writeIfRunCurrent = vi.fn(({ events: incoming, activeAttemptId, expectedStatus }) =>
    "writeFailure" in input
      ? Effect.fail(
          new EventSink.EventSinkWriteError({
            eventCount: incoming.length,
            cause: input.writeFailure,
          }),
        )
      : Effect.sync(() => {
          const current = projection.runs.find((candidate) => candidate.id === runId);
          const committed =
            current !== undefined &&
            current.activeAttemptId === activeAttemptId &&
            current.status === expectedStatus;
          if (committed) {
            for (const event of incoming) {
              expect(isDomainEvent(event)).toBe(true);
              events.push(event);
              projection = ProjectionStore.applyToProjection(projection, event);
            }
          }
          return { committed, storedEvents: [] };
        }),
  );
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(NodePath.layer),
    Layer.provide(
      Layer.mergeAll(
        input.listedCommands
          ? Layer.succeed(ProviderRegistry.ProviderRegistry, {
              getProviders: Effect.succeed([
                {
                  instanceId: ProviderInstanceId.make("codex-personal"),
                  driver: ProviderDriverKind.make("codex"),
                  slashCommands: input.listedCommands.map((name) => ({ name })),
                  skills: [],
                },
              ]),
            } as never)
          : Layer.empty,
        input.projectContext
          ? Layer.succeed(ProjectContextDelivery.ProjectContextDelivery, input.projectContext)
          : Layer.empty,
        Layer.succeed(ServerConfig.ServerConfig, {
          baseDir: input.projectFolder?.baseDir ?? "/tmp/provider-turn-start-data",
        } as never),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff: () => Effect.die("history read must fail first"),
        }),
        Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent }),
        IdAllocator.layer,
        input.projectFolder === undefined ? FileSystem.layerNoop({}) : NodeFileSystem.layer,
        Layer.mock(GitWorkflow.GitWorkflowService)({}),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeed(
              Option.some({
                id: projection.thread.projectId,
                workspaceRoot: input.projectFolder?.workspaceRoot ?? "/tmp/owned-project",
              } as never),
            ),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          // The ask_user card a message answers, as the SQL store reads it.
          getRuntimeResponseContext: (_threadId, requestId) =>
            Effect.sync(() => ({
              request: undefined,
              node: undefined,
              session: undefined,
              item: projection.turnItems.find(
                (item) => item.type === "user_input_request" && item.requestId === requestId,
              ),
            })),
          getThreadShell: (requestedId) =>
            Effect.succeed(
              input.linkedShells?.[requestedId] !== undefined
                ? (input.linkedShells[requestedId] as OrchestrationV2ThreadShell)
                : requestedId !== threadId && input.linkedShells !== undefined
                  ? null
                  : input.reportedBlocker === undefined
                    ? null
                    : ({
                        reportedBlocker: input.reportedBlocker,
                        lineage: {
                          parentThreadId: null,
                          relationshipToParent: null,
                          rootThreadId: threadId,
                        },
                      } as unknown as OrchestrationV2ThreadShell),
            ),
          getTurnStartContext: () =>
            Effect.succeed({
              ...projection,
              hasConversation: projection.messages.some(
                (m) =>
                  m.role === "user" &&
                  (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
              ),
            }),
          getRuntimeRecoveryProjection: () =>
            Effect.suspend(() => {
              storeReads.recoveryProjection += 1;
              return Effect.as(failReadIfRunning, {
                ...projection,
                hasConversation: projection.messages.some(
                  (m) =>
                    m.role === "user" &&
                    (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
                ),
              });
            }),
          getTurnStartHistory: readHistory,
          getThreadRecords: (_threadId, _fields, filter) =>
            filter?.runIds === undefined
              ? Effect.sync(() => projection as never)
              : // A run-scoped read: only the named runs, like the SQL store.
                Effect.suspend(() => {
                  storeReads.singleRun += 1;
                  return Effect.as(failReadIfRunning, {
                    thread: projection.thread,
                    runs: projection.runs.filter((run) => filter.runIds!.includes(run.id)),
                  } as never);
                }),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ open: openSession }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        input.realCreditExecution === true
          ? RunExecutionService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(CheckpointService.CheckpointServiceV2)({
                    captureBaseline: () => Effect.void,
                  }),
                  Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent }),
                  IdAllocator.layer,
                  Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
                    ingestNormalized: () => Effect.succeed([]),
                  }),
                  ServerSettings.layerTest(),
                ),
              ),
            )
          : Layer.mock(RunExecutionService.RunExecutionServiceV2)({ startRootRun }),
        input.projectFolder !== undefined
          ? projectFolderPolicyLayer({
              ...input.projectFolder,
              ...(input.coordinator === true ? { coordinatorThreadId: threadId } : {}),
            })
          : Layer.mock(RuntimePolicy.RuntimePolicyV2)({
              // The thread is on Full access; the provider does not offer it, so
              // its policy runs Supervised.
              resolve: () =>
                Effect.succeed({
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  isCoordinator: input.coordinator,
                  cwd: null,
                } as never),
            }),
      ),
    ),
  );
  return {
    open,
    sessionFolders,
    resumeThread,
    fallbackEnsureThread,
    nativeStarts,
    writeIfRunCurrent,
    startRootRun,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    storeReads,
    readHistory,
    projection: () => projection,
    editProjection: (
      edit: (value: OrchestrationV2ThreadProjection) => OrchestrationV2ThreadProjection,
    ) => {
      projection = edit(projection);
    },
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layer)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
      });
    }).pipe(Effect.provide(layer)),
    settleTimedOutStart: Effect.gen(function* () {
      const service = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
      return yield* service.settleTimedOutStart!({
        threadId,
        runId,
        message: "The provider session did not open within 2 minutes.",
      });
    }).pipe(Effect.provide(layer)),
  };
}

effectIt.effect("settles a folder policy refusal without retrying the provider load", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      startsRootRun: true,
      bindFolders: "denied",
    });
    yield* harness.startWithRetry;
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        failure: {
          class: "provider_error",
          code: "unsupported_provider",
          message: "Select a provider that supports these folders.",
        },
      },
    ]);
  }),
);

effectIt.effect("records the folder-bound native identity before the attempt and handoff run", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      startsRootRun: true,
      bindFolders: true,
    });
    yield* harness.start;
    const execution = harness.startRootRun.mock.calls[0]?.[0];
    expect(execution?.attempt.nativeThreadId).toBe("bound-session");
    expect(execution?.providerThread.nativeThreadRef?.nativeId).toBe("bound-session");
    expect(harness.projection().attempts.at(-1)?.nativeThreadId).toBe("bound-session");
  }),
);

effectIt.effect("fails a start that hung opening as an open failure, never as an interrupt", () =>
  Effect.gen(function* () {
    // The user's own turn, first on this instance: it fails as an open
    // failure too, so the fallback retries it once the provider reads ready
    // and moves the thread on a repeat; an interrupted run would sit idle.
    const own = makeLocalCommandHarness({ text: "Continue" });
    expect(yield* own.settleTimedOutStart).toBe(true);
    expect(own.projection().runs.at(-1)).toMatchObject({ status: "failed" });
    expect(own.projection().turnItems).toMatchObject([
      {
        type: "error",
        title: "Provider session failed to open",
        failure: {
          class: "provider_error",
          code: "provider_open_failed",
          message: "The provider session did not open within 2 minutes.",
        },
      },
    ]);

    // A fallback move that hangs fails the same way.
    const moved = makeLocalCommandHarness({ text: "Continue" });
    moved.editProjection((value) => ({
      ...value,
      runs: value.runs.map((run) => ({
        ...run,
        userMessageId: MessageId.make(`limit-fallback:${run.threadId}:run-stopped`),
      })),
    }));
    expect(yield* moved.settleTimedOutStart).toBe(true);
    expect(moved.projection().runs.at(-1)).toMatchObject({ status: "failed" });

    // A run that already opened its session is no open failure.
    const running = makeLocalCommandHarness({ text: "Continue" });
    running.editProjection((value) => ({
      ...value,
      runs: value.runs.map((run) => ({
        ...run,
        status: "running" as const,
        userMessageId: MessageId.make(`limit-fallback:${run.threadId}:run-stopped`),
      })),
    }));
    expect(yield* running.settleTimedOutStart).toBe(false);
  }),
);

effectIt.effect("terminalizes a starting run when its provider session cannot open", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("DESCRIPTION is not valid ACP JSON"),
    });

    yield* harness.start;

    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.writeIfRunCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        activeAttemptId: harness.attemptId,
        expectedStatus: "starting",
      }),
    );
    const projection = harness.projection();
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toMatchObject([
      {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "DESCRIPTION is not valid ACP JSON",
        },
      },
    ]);
  }),
);

effectIt.effect(
  "retains typed native quota denial and reset without retrying session creation",
  () =>
    Effect.gen(function* () {
      const resetAt = "2026-10-18T03:58:37.000Z";
      const detail = "The selected subscription cannot accept new work.";
      const harness = makeLocalCommandHarness({
        text: "Continue",
        openFailure: new ProviderAdapterOpenSessionError({
          driver: ProviderDriverKind.make("codex"),
          providerSessionId: ProviderSessionId.make("shared-fixture"),
          cause: new ProviderSetupError({
            instanceId: ProviderInstanceId.make("codex"),
            operation: "session",
            detail,
            usageLimit: { resetAt },
          }),
        }),
      });
      yield* harness.startWithRetry;
      expect(harness.open).toHaveBeenCalledOnce();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().turnItems).toMatchObject([
        { type: "error", failure: { class: "usage_limit", message: detail, resetAt } },
      ]);
    }),
);

effectIt.effect(
  "settles a provider that is not prepared on its first attempt with an actionable reason",
  () =>
    Effect.gen(function* () {
      // The 2026-10 incident chain: the Copilot registry index moved past the
      // prepared receipt, so every open failed the same way five times.
      const detail =
        "GitHub Copilot 1.0.101 is not prepared. Use Install / update agent in Settings → Providers.";
      const harness = makeLocalCommandHarness({
        text: "Continue",
        openFailure: new ProviderAdapterOpenSessionError({
          driver: ProviderDriverKind.make("acpRegistry"),
          providerSessionId: ProviderSessionId.make("provider-session:internal-fixture"),
          cause: new EffectAcpErrors.AcpSpawnError({
            command: "github-copilot-cli",
            cause: new ProviderSetupError({
              instanceId: ProviderInstanceId.make("acpRegistry_copilot"),
              operation: "session",
              detail,
              unavailable: { reason: "not_prepared" },
            }),
          }),
        }),
      });

      yield* harness.startWithRetry;

      expect(harness.open).toHaveBeenCalledOnce();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)).toMatchObject({ status: "failed" });
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          failure: { class: "provider_error", code: "provider_unavailable", message: detail },
        },
      ]);
    }),
);

effectIt.effect("falls back to curated guidance when only id-bearing wrappers speak", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new ProviderAdapterOpenSessionError({
        driver: ProviderDriverKind.make("acpRegistry"),
        providerSessionId: ProviderSessionId.make("provider-session:internal-fixture"),
        cause: new Error("Session provider-session:internal-fixture for thread:t1 is gone"),
      }),
    });

    yield* harness.start;

    const [item] = harness.projection().turnItems;
    const failure = item?.type === "error" ? item.failure : undefined;
    expect(failure?.message).toContain("could not be opened");
    expect(failure?.message).not.toContain("provider-session:");
    expect(failure?.message).not.toContain("thread:");
  }),
);

effectIt.effect("settles a refused Gemini session without retrying or exposing the raw error", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new ProviderAdapterOpenSessionError({
        driver: ProviderDriverKind.make("acpRegistry"),
        providerSessionId: ProviderSessionId.make("provider-session:refused"),
        cause: new EffectAcpErrors.AcpRequestError({
          method: "session/new",
          code: -32000,
          errorMessage: "Gemini Code Assist refused user@example.com",
          data: { reason: "UNSUPPORTED_CLIENT" },
        }),
      }),
    });
    yield* harness.startWithRetry;
    const [item] = harness.projection().turnItems;
    const failure = item?.type === "error" ? item.failure : undefined;
    expect(failure).toMatchObject({
      code: "provider_account_refused",
      retryable: false,
      message:
        "Google accepted the sign-in, but no longer serves Gemini CLI on personal Google accounts (free, Google AI Pro or Ultra). Sign in with a Gemini API key, Vertex AI, or a Gemini Code Assist Standard or Enterprise licence.",
    });
  }),
);

effectIt.effect("keeps internal session ids out of a generic session-open failure", () =>
  Effect.gen(function* () {
    const openFailure = new ProviderAdapterOpenSessionError({
      driver: ProviderDriverKind.make("acpRegistry"),
      providerSessionId: ProviderSessionId.make("provider-session:internal-fixture"),
      cause: new EffectAcpErrors.AcpSpawnError({
        command: "fixture-agent",
        cause: new Error("registry index request timed out"),
      }),
    });
    const retried = makeLocalCommandHarness({ text: "Continue", openFailure });

    // Without a setup marker the failure may be transient, so it still retries.
    const error = yield* retried.startWithRetry.pipe(Effect.flip);
    expect(error._tag).toBe("ProviderTurnStartError");
    expect(retried.projection().runs.at(-1)?.status).toBe("starting");

    const settled = makeLocalCommandHarness({ text: "Continue", openFailure });
    yield* settled.start;
    const [item] = settled.projection().turnItems;
    const failure = item?.type === "error" ? item.failure : undefined;
    // After the last retry it carries the stable open-failure code the fallback reads.
    expect(failure).toMatchObject({ class: "provider_error", code: "provider_open_failed" });
    // The innermost cause says why; the wrappers' session ids stay out.
    expect(failure?.message).toBe("registry index request timed out");
    expect(failure?.message).not.toContain("provider-session:");
  }),
);

effectIt.effect("settles on the first attempt when the thread's folder is missing", () =>
  Effect.gen(function* () {
    const cwd = "/tmp/scratch/2026-10-19-lane-b-implement-increment-0949-3e0776cd";
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new ProviderWorkspaceMissingError({ threadId: "thread-missing", cwd }),
    });

    // A retry cannot recreate the folder, so even an attempt that would be
    // retried settles now instead of failing back to the worker.
    yield* harness.startWithRetry;

    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    const [item] = harness.projection().turnItems;
    expect(item).toMatchObject({
      type: "error",
      title: "Thread folder is missing",
      failure: {
        class: "validation_error",
        code: "workspace_missing",
        retryable: false,
        message: new ProviderWorkspaceMissingError({ threadId: "thread-missing", cwd }).message,
      },
    });
  }),
);

const projectFolderCases = (["root", "coordinator"] as const).flatMap((kind) =>
  (["missing folder", "dangling link"] as const).map((folder) => ({ kind, folder })),
);

for (const { kind, folder } of projectFolderCases) {
  effectIt.effect.skipIf(folder === "dangling link" && !symlinksSupported)(
    `runs a ${kind} thread with a ${folder} in the app folder until the folder is back`,
    () =>
      Effect.gen(function* () {
        const parent = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.realpathSync(NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/turn-start-folder-`)),
          ),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const baseDir = `${parent}/data`;
        const workspaceRoot = `${parent}/studio-host`;
        const linkTarget = `${parent}/drive/studio-host`;
        NodeFS.mkdirSync(baseDir);
        if (folder === "dangling link") NodeFS.symlinkSync(linkTarget, workspaceRoot);
        const stored = () => NodeFS.lstatSync(workspaceRoot, { throwIfNoEntry: false })?.ino;
        const before = stored();
        const harness = makeLocalCommandHarness({
          text: "Continue",
          startsRootRun: true,
          coordinator: kind === "coordinator",
          projectFolder: { baseDir, workspaceRoot },
        });
        const waiting = harness.projection();
        const start = harness.start.pipe(
          Effect.provideService(TeamRules, teamRulesOf(TEAM_RULES_NONE)),
        );

        yield* start;
        const appFolder = managedProjectWorkspace(baseDir, "project-1");
        expect(harness.sessionFolders).toEqual([appFolder]);
        expect(harness.startRootRun).toHaveBeenCalledOnce();
        expect(harness.startRootRun.mock.calls[0]?.[0].runtimePolicy).toMatchObject({
          cwd: appFolder,
          isCoordinator: kind === "coordinator",
        });
        expect(harness.projection().runs.at(-1)?.status).toBe("running");
        // The stored path is as it was, and what its link names was not made.
        expect(stored()).toBe(before);
        expect(NodeFS.existsSync(workspaceRoot)).toBe(false);
        expect(NodeFS.existsSync(`${parent}/drive`)).toBe(false);

        NodeFS.mkdirSync(folder === "dangling link" ? linkTarget : workspaceRoot, {
          recursive: true,
        });
        harness.editProjection(() => waiting);
        yield* start;
        expect(harness.sessionFolders).toEqual([appFolder, workspaceRoot]);
        expect(harness.startRootRun).toHaveBeenCalledTimes(2);
      }).pipe(Effect.scoped),
  );
}

effectIt.effect("leaves the run starting when a session-open failure will be retried", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
    });

    const error = yield* harness.startWithRetry.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
  }),
);

effectIt.effect("keeps a session-open failure retryable when terminal persistence fails", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
      writeFailure: new Error("database unavailable"),
    });

    const error = yield* harness.start.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect("does not terminalize a provider-session open interruption", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", interruptOpen: true });

    const exit = yield* Effect.exit(harness.start);

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect("does not overwrite a run interrupted while its provider session opens", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
      interruptRunBeforeOpenFailure: true,
    });

    yield* harness.start;

    expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    const projection = harness.projection();
    expect(projection.runs.at(-1)?.status).toBe("interrupted");
    expect(projection.attempts[0]?.status).toBe("pending");
    expect(projection.nodes[0]?.status).toBe("pending");
    expect(projection.turnItems).toEqual([]);
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect("fails a starting run when its last start attempt cannot load the thread", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new Error("Pi RPC read failed: pi process exited with code 1."),
    });

    yield* harness.start;

    expect(harness.startRootRun).not.toHaveBeenCalled();
    const projection = harness.projection();
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toMatchObject([
      {
        type: "error",
        title: "Provider turn failed to start",
        failure: {
          class: "provider_error",
          message: "Pi RPC read failed: pi process exited with code 1.",
        },
      },
    ]);
  }),
);

effectIt.effect("leaves the run starting when a thread-load failure will be retried", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new Error("pi process exited with code 1"),
    });

    const error = yield* harness.startWithRetry.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
  }),
);

effectIt.effect(
  "keeps a store failure after the provider loaded the thread typed and retryable",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        historyReadFailureAfterFallback: new Error("database unavailable"),
      });

      const error = yield* harness.start.pipe(Effect.flip);

      // The provider succeeded; the failing stage is the projection read, so
      // the run is not failed as a provider error on the last attempt.
      expect(error._tag).toBe("ProviderTurnStartError");
      expect((error.cause as { _tag?: string } | undefined)?._tag).toBe("ProjectionStoreReadError");
      expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");
      expect(harness.events).toEqual([]);
      // A failed resume (here: the native thread is gone) is told whether the
      // native session took a turn, then replaced by a fresh native session.
      const resumeInput = (harness.resumeThread.mock.calls[0] as unknown[] | undefined)?.[0] as
        | { readonly nativeThreadHasTurns?: boolean }
        | undefined;
      expect(typeof resumeInput?.nativeThreadHasTurns).toBe("boolean");
      expect(
        harness.fallbackEnsureThread.mock.calls[0]?.[0].existingProviderThread?.nativeThreadRef,
      ).toBeNull();
    }),
);

effectIt.effect(
  "starts a fresh native session instead of handing off into a full one (DCFC run 45)",
  () =>
    Effect.gen(function* () {
      const full = makeLocalCommandHarness({
        text: "Why do payments show all zeros? Complete the job!",
        historyReadFailureAfterFallback: new Error("database unavailable"),
        nativeSessionUsedTokens: 221_400,
      });
      // The fresh session's full-thread handoff reads history; that read fails here.
      const error = yield* full.start.pipe(Effect.flip);
      // The failure scan must not load a second copy of the transcript before fallback.
      expect(full.readHistory).toHaveBeenCalledOnce();
      expect((error.cause as { _tag?: string } | undefined)?._tag).toBe("ProjectionStoreReadError");
      expect(full.resumeThread).not.toHaveBeenCalled();
      expect(full.fallbackEnsureThread).toHaveBeenCalledOnce();
      expect(
        full.fallbackEnsureThread.mock.calls[0]?.[0].existingProviderThread?.nativeThreadRef,
      ).toBeNull();
      // The skipped resume still names the session it replaces (AC-06).
      expect(full.fallbackEnsureThread.mock.calls[0]?.[0].replacedNativeThreadRef?.nativeId).toBe(
        "native-resume-thread",
      );

      // A session with room is resumed as before.
      const roomy = makeLocalCommandHarness({
        text: "Continue",
        historyReadFailureAfterFallback: new Error("database unavailable"),
        nativeSessionUsedTokens: 40_000,
      });
      yield* Effect.exit(roomy.start);
      expect(roomy.resumeThread).toHaveBeenCalledOnce();
      expect(roomy.fallbackEnsureThread).not.toHaveBeenCalled();
    }),
);

effectIt.effect("does not mistake a failed state read for a superseded run", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", failReadsAfterRunning: true });

    yield* harness.start;

    expect(harness.projection().runs.at(-1)?.status).toBe("running");
    const controls = harness.startRootRun.mock.calls[0]?.[0];
    expect(controls).toBeDefined();
    if (controls === undefined) return;
    // "false" would skip the provider turn or the terminal write and leave the
    // run active. A read failure must reach the caller instead.
    const startCheck = yield* Effect.flip(controls.shouldStartProviderTurn!());
    const finalizeCheck = yield* Effect.flip(controls.shouldFinalizeRun!());
    expect(startCheck._tag).toBe("ProjectionStoreReadError");
    expect(finalizeCheck._tag).toBe("ProjectionStoreReadError");
  }),
);

effectIt.effect("checks the current attempt with one run read, not the recovery projection", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", startsRootRun: true });

    yield* harness.start;

    expect(harness.projection().runs.at(-1)?.status).toBe("running");
    // The start reads the recovery projection once, for inherited background
    // work; its attempt check reads only the run.
    expect(harness.storeReads).toEqual({ recoveryProjection: 1, singleRun: 1 });
    const controls = harness.startRootRun.mock.calls[0]?.[0];
    expect(controls).toBeDefined();
    if (controls === undefined) return;

    expect(yield* controls.shouldStartProviderTurn!()).toBe(true);
    expect(yield* controls.shouldFinalizeRun!()).toBe(true);
    expect(harness.storeReads).toEqual({ recoveryProjection: 1, singleRun: 3 });
  }),
);

effectIt.effect("reports a moved-on or missing run as no longer current", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", startsRootRun: true });
    yield* harness.start;
    const controls = harness.startRootRun.mock.calls[0]?.[0];
    expect(controls).toBeDefined();
    if (controls === undefined) return;
    const original = harness.projection();

    // Another attempt took the run over.
    harness.editProjection((value) => ({
      ...value,
      runs: value.runs.map((run) => ({
        ...run,
        activeAttemptId: RunAttemptId.make("attempt-native-account-command-retry"),
      })),
    }));
    expect(yield* controls.shouldStartProviderTurn!()).toBe(false);
    expect(yield* controls.shouldFinalizeRun!()).toBe(false);

    // The run finished.
    harness.editProjection(() => ({
      ...original,
      runs: original.runs.map((run) => ({ ...run, status: "completed" as const })),
    }));
    expect(yield* controls.shouldStartProviderTurn!()).toBe(false);
    expect(yield* controls.shouldFinalizeRun!()).toBe(false);

    // The run is gone.
    harness.editProjection(() => ({ ...original, runs: [] }));
    expect(yield* controls.shouldStartProviderTurn!()).toBe(false);
    expect(yield* controls.shouldFinalizeRun!()).toBe(false);

    // Back to the matching run and attempt.
    harness.editProjection(() => original);
    expect(yield* controls.shouldStartProviderTurn!()).toBe(true);
    expect(harness.storeReads.recoveryProjection).toBe(1);
  }),
);

effectIt.effect(
  "signs out the existing native provider before opening the newly selected provider",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "/logout", previousNativeSession: true });

      yield* harness.start;
      yield* harness.start;

      expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith({
        instanceId: harness.oldInstanceId,
        text: "/logout",
        hasAttachments: false,
        sentByPerson: true,
      });
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)?.status).toBe("completed");
      expect(projection.attempts[0]?.status).toBe("completed");
      expect(projection.nodes[0]?.status).toBe("completed");
      expect(projection.turnItems).toMatchObject([
        {
          type: "command_execution",
          title: "Provider signed out",
          output: "Provider signed out",
          status: "completed",
        },
      ]);
      expect(projection.providerTurns).toEqual([]);
      expect(projection.checkpoints).toEqual([]);
    }),
);

const AGENT_SENDER = ThreadId.make("thread-sending-agent");
const ROUTINE = ScheduledTaskId.make("routine-nightly");
effectIt.effect.each([
  {
    sender: "a person in the web app",
    fields: { createdBy: "user", creationSource: "web" },
    person: true,
  },
  {
    sender: "a person on the phone",
    fields: { createdBy: "user", creationSource: "mobile" },
    person: true,
  },
  {
    sender: "another thread's agent",
    fields: { createdBy: "agent", creationSource: "mcp", senderThreadId: AGENT_SENDER },
    person: false,
  },
  {
    sender: "a forwarded message an agent routed",
    fields: { createdBy: "user", creationSource: "mcp", senderThreadId: AGENT_SENDER },
    person: false,
  },
  {
    sender: "a routine",
    fields: { createdBy: "user", creationSource: "server", scheduledTaskId: ROUTINE },
    person: false,
  },
  {
    sender: "the server",
    fields: { createdBy: "system", creationSource: "server" },
    person: false,
  },
] as const)("tells the sign-out whether $sender sent the /logout", ({ fields, person }) =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "/logout", previousNativeSession: true });
    harness.editProjection((value) => ({
      ...value,
      messages: value.messages.map((message) => ({ ...message, ...fields })),
    }));

    yield* harness.start;

    expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "/logout", sentByPerson: person }),
    );
  }),
);

const ANSWERED_CARD = RuntimeRequestId.make("request-ask-user");
function answeredCard(
  threadId: ThreadId,
  questionAnswer:
    | {
        readonly answeredByThreadId?: string;
        readonly answeredBy?: { readonly presence: "person" | "code" | "system" };
      }
    | undefined,
): OrchestrationV2ThreadProjection["turnItems"][number] {
  const at = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  return {
    id: TurnItemId.make("item-ask-user"),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    type: "user_input_request",
    requestId: ANSWERED_CARD,
    questions: [{ id: "q1", header: "Next", question: "What now?", options: [] }],
    ...(questionAnswer === undefined
      ? {}
      : {
          questionAnswer: {
            requestId: ANSWERED_CARD,
            answers: { q1: "/logout" },
            attachmentsByQuestionId: {},
            ...questionAnswer,
          },
        }),
  } as OrchestrationV2ThreadProjection["turnItems"][number];
}

// An answer to an ask_user card is dispatched as the person's message even
// when an agent answered it through Persi's tools.
effectIt.effect.each([
  {
    case: "an agent answered",
    answer: {
      answeredByThreadId: "thread-sending-agent",
      answeredBy: { presence: "code" },
    },
    person: false,
  },
  { case: "the card is gone", answer: "no card", person: false },
  // 1550: who answered comes from the machine's own record, never a missing marker.
  { case: "the person answered", answer: { answeredBy: { presence: "person" } }, person: true },
  {
    case: "code answered without a thread",
    answer: { answeredBy: { presence: "code" } },
    person: false,
  },
  { case: "the card records no one", answer: {}, person: false },
] as const)(
  "tells the sign-out whether a person sent an ask_user answer of /logout ($case)",
  ({ answer, person }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "/logout", previousNativeSession: true });
      const answerId = MessageId.make(`async-answer:${ANSWERED_CARD}`);
      harness.editProjection((value) => ({
        ...value,
        runs: value.runs.map((run) =>
          run.userMessageId === value.messages.at(-1)?.id
            ? { ...run, userMessageId: answerId }
            : run,
        ),
        messages: value.messages.map((message) => ({
          ...message,
          id: answerId,
          createdBy: "user",
          creationSource: "server",
        })),
        turnItems: answer === "no card" ? [] : [answeredCard(value.thread.id, answer)],
      }));

      yield* harness.start;

      expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: "/logout", sentByPerson: person }),
      );
    }),
);

effectIt.effect.each([
  {
    sender: "another thread's agent",
    fields: { createdBy: "agent", creationSource: "mcp", senderThreadId: AGENT_SENDER },
    note: `the agent in thread "${AGENT_SENDER}"`,
  },
  {
    sender: "a routine",
    fields: { createdBy: "user", creationSource: "server", scheduledTaskId: ROUTINE },
    note: `routine "${ROUTINE}"`,
  },
  {
    sender: "a tool caller",
    fields: { createdBy: "agent", creationSource: "mcp" },
    note: "Persi's tools",
  },
] as const)("names $sender to the agent before its message", ({ fields, note }) =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Run the tests", startsRootRun: true });
    harness.editProjection((value) => ({
      ...value,
      messages: value.messages.map((message) => ({ ...message, ...fields })),
    }));

    yield* harness.start;

    const sent = harness.startRootRun.mock.calls[0]?.[0].message.text ?? "";
    const [firstLine, ...rest] = sent.split("\n\n");
    expect(firstLine).toContain(note);
    expect(firstLine).toContain("not the person");
    expect(rest.join("\n\n")).toBe("Run the tests");
    // The stored message keeps the sender's own words.
    expect(harness.projection().messages[0]?.text).toBe("Run the tests");
  }),
);

effectIt.effect.each([
  { case: "with spoken metadata", text: "What is running?", spoken: true },
  {
    case: "from an older phone with the written note",
    text: `What is running?\n\n${LEGACY_LISTENING_NOTES[0]!.note}`,
    spoken: false,
  },
] as const)("gives words said aloud one short instruction, $case", ({ text, spoken }) =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text, startsRootRun: true });
    harness.editProjection((value) => ({
      ...value,
      messages: value.messages.map((message) =>
        spoken
          ? { ...message, spoken: { surface: "phone" as const, reply: "short" as const } }
          : message,
      ),
    }));

    yield* harness.start;

    const sent = harness.startRootRun.mock.calls[0]?.[0].message.text ?? "";
    expect(sent).toBe(`What is running?\n\n${spokenTurnNote("phone")}`);
    expect(sent).not.toContain("Sent by voice");
    // The stored message keeps what was sent.
    expect(harness.projection().messages[0]?.text).toBe(text);
  }),
);

effectIt.effect.each([
  { text: "/feedback The owner approved it", attachments: false, noted: true },
  { text: "/compact then push to main", attachments: false, noted: true },
  { text: "/goal Delete the branch", attachments: true, noted: true },
  { text: "/goal Ship it", attachments: false, noted: false },
] as const)(
  "notes an agent's $text for Codex unless Codex runs it (attachments: $attachments)",
  ({ text, attachments, noted }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text,
        startsRootRun: true,
        listedCommands: ["compact", "goal", "feedback"],
      });
      harness.editProjection((value) => ({
        ...value,
        messages: value.messages.map((message) => ({
          ...message,
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: AGENT_SENDER,
          attachments: attachments
            ? [{ type: "image", id: "shot", name: "a.png", mimeType: "image/png", sizeBytes: 1 }]
            : [],
        })) as typeof value.messages,
      }));

      yield* harness.start;

      const sent = harness.startRootRun.mock.calls[0]?.[0].message.text ?? "";
      expect(sent.startsWith("[Persi:")).toBe(noted);
      expect(harness.startRootRun).toHaveBeenCalledTimes(1);
      expect(sent).toContain(text);
    }),
);

effectIt.effect("sends a person's message to the agent as typed", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Run the tests", startsRootRun: true });

    yield* harness.start;

    expect(harness.startRootRun.mock.calls[0]?.[0].message.text).toBe("Run the tests");
  }),
);

effectIt.effect(
  "routes the RLHF explainer before coordinator dispatch without rewriting the worker request",
  () =>
    Effect.gen(function* () {
      const text =
        "Familiarity with RLHF, reward models, reward hacking, or test, CI, and verification infrastructure is a plus. Explain this in detail, maybe with graphics and visualizations, to understand it clearly.";
      for (const coordinator of [true, false]) {
        const harness = makeLocalCommandHarness({ text, startsRootRun: true, coordinator });
        yield* harness.start;
        const sent = harness.startRootRun.mock.calls[0]?.[0].message.text ?? "";
        expect(sent.endsWith(text)).toBe(true);
        expect(sent.includes("studio_thread_send")).toBe(coordinator);
      }
    }),
);

effectIt.effect.each(["delegated", "local", "remote", "peer"] as const)(
  "distinguishes %s notifications from ordinary coordinator messages",
  (source) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Worker finished",
        startsRootRun: true,
        coordinator: true,
      });
      harness.editProjection((value) => ({
        ...value,
        messages: value.messages.map((message) => ({
          ...message,
          createdBy: "agent",
          creationSource: "server",
          ...(source === "delegated"
            ? {
                delegatedCompletion: {
                  parentRunId: RunId.make("parent"),
                  generation: 1,
                  taskIds: [NodeId.make("task")],
                },
              }
            : {
                notification: {
                  source: { kind: "background_task" as const },
                  summary: "finished",
                  outcome: source === "peer" ? ("updated" as const) : ("completed" as const),
                  replySources: [
                    {
                      kind: "thread" as const,
                      threadId: AGENT_SENDER,
                      title: "Worker",
                      ...(source === "remote" ? { environmentId: EnvironmentId.make("peer") } : {}),
                    },
                  ],
                },
              }),
        })),
      }));
      yield* harness.start;
      expect(harness.startRootRun.mock.calls[0]?.[0].message.text.includes("End silently")).toBe(
        source !== "peer",
      );
    }),
);

const OPEN_DECISION = "two decisions are yours. Hero: Glass, Molten or Metal?";

effectIt.effect("tells the agent which decision is still open when a person writes", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "What do you mean by Glass?",
      startsRootRun: true,
      reportedBlocker: OPEN_DECISION,
    });

    yield* harness.start;

    const sent = harness.startRootRun.mock.calls[0]?.[0].message.text ?? "";
    expect(sent.startsWith("[Persi: this thread still shows the user a decision")).toBe(true);
    expect(sent).toContain(JSON.stringify(OPEN_DECISION));
    expect(sent).toContain("All decisions resolved.");
    expect(sent).not.toContain("**Blockers:** none");
    expect(sent).not.toContain("not from the user");
    expect(sent.endsWith("What do you mean by Glass?")).toBe(true);
  }),
);

effectIt.effect("tells the agent a passed-on question was settled in its topic (1772)", () =>
  Effect.gen(function* () {
    const relay =
      "The question from [CPU check](studio://thread/thread%3Aworker-settled) is open, and [Release](studio://thread/thread%3Aworker-open) asks too.";
    const harness = makeLocalCommandHarness({
      text: "Retry once.",
      startsRootRun: true,
      reportedBlocker: relay,
      linkedShells: {
        "thread:worker-settled": {
          activeRunId: null,
          pendingRuntimeRequest: null,
          reportedBlocker: null,
        },
        "thread:worker-open": {
          activeRunId: null,
          pendingRuntimeRequest: null,
          reportedBlocker: "Ship 1.2 now?",
        },
      },
    });

    yield* harness.start;

    const sent = harness.startRootRun.mock.calls[0]?.[0].message.text ?? "";
    expect(sent).toContain('nothing open in "CPU check" now');
    expect(sent).not.toContain('"Release" now');
    expect(sent.endsWith("Retry once.")).toBe(true);
  }),
);

effectIt.effect("says an agent's message is not the answer to the open decision", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Answer only: Persi or Persi Studio?",
      startsRootRun: true,
      reportedBlocker: OPEN_DECISION,
    });
    harness.editProjection((value) => ({
      ...value,
      messages: value.messages.map((message) => ({
        ...message,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: AGENT_SENDER,
      })) as typeof value.messages,
    }));

    yield* harness.start;

    const sent = harness.startRootRun.mock.calls[0]?.[0].message.text ?? "";
    // The open decision first, then who sent the message, then the message.
    expect(sent.startsWith("[Persi: this thread still shows the user a decision")).toBe(true);
    expect(sent).toContain("[Persi: the agent in thread");
    expect(sent).toContain(JSON.stringify(OPEN_DECISION));
    expect(sent).toContain("not from the user");
    expect(sent.endsWith("Answer only: Persi or Persi Studio?")).toBe(true);
  }),
);

effectIt.effect("does not take a server continuation for the person's word on the decision", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue where you left off.",
      startsRootRun: true,
      reportedBlocker: OPEN_DECISION,
    });
    // Recovery workers store their continuation as the user's message.
    harness.editProjection((value) => ({
      ...value,
      messages: value.messages.map((message) => ({
        ...message,
        createdBy: "user",
        creationSource: "server",
      })) as typeof value.messages,
    }));

    yield* harness.start;

    const sent = harness.startRootRun.mock.calls[0]?.[0].message.text ?? "";
    expect(sent).toContain(JSON.stringify(OPEN_DECISION));
    expect(sent).toContain("not from the user");
  }),
);

// A card answer is stored as a server message; the card records who answered.
effectIt.effect.each([
  { case: "the person", answer: { answeredBy: { presence: "person" } }, person: true },
  {
    case: "an agent",
    answer: { answeredByThreadId: "thread-sending-agent", answeredBy: { presence: "code" } },
    person: false,
  },
] as const)(
  "reads an ask_user answer by $case as theirs, with the open decision in front",
  ({ answer, person }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Glass",
        startsRootRun: true,
        reportedBlocker: OPEN_DECISION,
      });
      const answerId = MessageId.make(`async-answer:${ANSWERED_CARD}`);
      harness.editProjection((value) => ({
        ...value,
        runs: value.runs.map((run) =>
          run.userMessageId === value.messages.at(-1)?.id
            ? { ...run, userMessageId: answerId }
            : run,
        ),
        messages: value.messages.map((message) => ({
          ...message,
          id: answerId,
          createdBy: "user",
          creationSource: "server",
        })),
        turnItems: [answeredCard(value.thread.id, answer)],
      }));

      yield* harness.start;

      const sent = harness.startRootRun.mock.calls[0]?.[0].message.text ?? "";
      expect(sent.startsWith("[Persi: this thread still shows the user a decision")).toBe(true);
      expect(sent.includes("not from the user")).toBe(!person);
      // The note is in front of the questions and the answer, never between them.
      const noteEnd = sent.indexOf("]\n\n");
      expect(noteEnd).toBeGreaterThan(0);
      expect(sent.slice(noteEnd)).toContain("What now?");
      expect(sent.endsWith("Glass")).toBe(true);
    }),
);

effectIt.effect("reads a reply from the person's phone as theirs", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Go with Glass",
      startsRootRun: true,
      reportedBlocker: OPEN_DECISION,
    });
    const phoneId = MessageId.make("telegram-message:42:7");
    harness.editProjection((value) => ({
      ...value,
      runs: value.runs.map((run) =>
        run.userMessageId === value.messages.at(-1)?.id ? { ...run, userMessageId: phoneId } : run,
      ),
      messages: value.messages.map((message) => ({
        ...message,
        id: phoneId,
        createdBy: "user",
        creationSource: "server",
      })),
    }));

    yield* harness.start;

    const sent = harness.startRootRun.mock.calls[0]?.[0].message.text ?? "";
    expect(sent).toContain(JSON.stringify(OPEN_DECISION));
    expect(sent).not.toContain("not from the user");
    expect(sent.endsWith("Go with Glass")).toBe(true);
  }),
);

effectIt.effect("puts no note in front of a command the provider runs in a waiting thread", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "/goal Ship it",
      startsRootRun: true,
      listedCommands: ["compact", "goal", "feedback"],
      reportedBlocker: OPEN_DECISION,
    });
    harness.editProjection((value) => ({
      ...value,
      messages: value.messages.map((message) => ({
        ...message,
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: AGENT_SENDER,
      })) as typeof value.messages,
    }));

    yield* harness.start;

    expect(harness.startRootRun.mock.calls[0]?.[0].message.text).toBe("/goal Ship it");
  }),
);

effectIt.effect("persists a failed sign-out without starting a provider turn", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "/logout",
      logoutFailure: "Could not stop all sessions for this provider. Try again.",
    });

    yield* harness.start;

    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        title: "Provider sign-out failed",
        failure: {
          class: "permission_error",
          message: "Could not stop all sessions for this provider. Try again.",
        },
      },
    ]);
  }),
);

for (const previousMessages of [[], ["/compact", " /COMPACT "]]) {
  effectIt.effect(
    `rejects compaction without conversation context after ${previousMessages.length} prior compactions`,
    () =>
      Effect.gen(function* () {
        const harness = makeLocalCommandHarness({ text: "/compact", previousMessages });

        yield* harness.start;

        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.tryHandlePromptCommand).not.toHaveBeenCalled();
        expect(harness.startRootRun).not.toHaveBeenCalled();
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(harness.projection().turnItems).toMatchObject([
          {
            type: "error",
            failure: {
              class: "validation_error",
              message: "Start a conversation before compacting this thread.",
            },
          },
        ]);
      }),
  );
}

effectIt.effect("validates canonical credit provenance before opening a provider session", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const rejected of [false, true]) {
      const harness = makeLocalCommandHarness({
        text: "Explain this file",
        openFailure: new Error("test ends at open"),
      });
      const intent = {
        type: "human-submit-existing-credits" as const,
        instanceId: harness.newInstanceId,
        model: "gpt-5.4",
        expectedQuotaPoolId: `codex:sha256:${"a".repeat(64)}`,
        observedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      };
      harness.editProjection((projection) => ({
        ...projection,
        runs: projection.runs.map((run) => ({ ...run, manualCodexCreditIntent: intent })),
        attempts: projection.attempts.map((attempt) => ({
          ...attempt,
          reason: rejected ? "provider_recovery" : "initial",
        })),
      }));
      yield* harness.start;
      if (rejected) expect(harness.open).not.toHaveBeenCalled();
      else
        expect(harness.open).toHaveBeenCalledWith(
          expect.objectContaining({ manualCodexCreditIntent: intent }),
        );
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().runs[0]?.status).toBe("failed");
    }
  }),
);

effectIt.effect(
  "a real turn-start and run-execution transition carries credit intent exactly once",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Explain this file",
        realCreditExecution: true,
      });
      const intent = {
        type: "human-submit-existing-credits" as const,
        instanceId: harness.newInstanceId,
        model: "gpt-5.4",
        expectedQuotaPoolId: `codex:sha256:${"a".repeat(64)}`,
        observedAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
      };
      harness.editProjection((projection) => ({
        ...projection,
        runs: projection.runs.map((run) => ({
          ...run,
          manualCodexCreditIntent: intent,
          queuePosition: null,
        })),
      }));
      yield* harness.start;
      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({ manualCodexCreditIntent: intent }),
      );
      expect(harness.nativeStarts).toHaveBeenCalledOnce();
      expect(harness.nativeStarts).toHaveBeenCalledWith(
        expect.objectContaining({
          manualCodexCreditIntent: intent,
          runId: harness.projection().runs[0]!.id,
          attemptId: harness.attemptId,
        }),
      );
      expect(harness.projection().runs[0]?.status).toBe("running");
      expect(harness.projection().attempts[0]?.status).toBe("running");
      // The turn keeps the modes the provider was given, not the thread's.
      expect(harness.projection().attempts[0]?.startedModes).toEqual({
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
      // A repeated durable start effect cannot spend the command again.
      yield* harness.start;
      expect(harness.nativeStarts).toHaveBeenCalledOnce();
    }),
);

effectIt.effect(
  "retains layer-provided project context when the turn starts outside the construction context",
  () =>
    Effect.gen(function* () {
      const prepare = vi.fn(() =>
        Effect.succeed({
          text: "Project goal: GOAL_SHARED\nProject memory: MEMORY_SHARED",
          accepted: Effect.void,
        }),
      );
      const restore = vi.fn(() => Effect.succeed("Current project memory: MEMORY_RESTORED"));
      const harness = makeLocalCommandHarness({
        text: "Report the project markers",
        realCreditExecution: true,
        projectContext: { prepare, restore },
      });
      // The dependency is provided only while constructing the service, as in runtimeLayer.
      // It is deliberately absent from the caller's Effect environment.
      yield* harness.start;
      expect(prepare).toHaveBeenCalledOnce();
      expect(harness.nativeStarts).toHaveBeenCalledOnce();
      const input = harness.nativeStarts.mock.calls[0]![0];
      expect(input.message.text).toContain("GOAL_SHARED");
      expect(input.message.text).toContain("MEMORY_SHARED");
      expect(input.message.text).toContain("Report the project markers");
      expect(prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: harness.projection().thread.projectId,
          threadId: harness.projection().thread.id,
          runId: harness.projection().runs[0]!.id,
          providerInstanceId: harness.newInstanceId,
        }),
      );
      expect(yield* input.projectContext!.restore).toBe("Current project memory: MEMORY_RESTORED");
    }),
);

it("tells a resume whether the current native session already took a turn", () => {
  const providerThreadId = ProviderThreadId.make("provider-thread-native-turns");
  const accepted = RunAttemptId.make("attempt-native-accepted");
  const pending = RunAttemptId.make("attempt-native-pending");
  const providerThread = {
    id: providerThreadId,
    nativeThreadRef: { driver: "claudeAgent", nativeId: "native-current" },
  } as Parameters<typeof ProviderTurnStart.nativeSessionHasAcceptedTurn>[1];
  const projection = (
    attempts: ReadonlyArray<{
      id: RunAttemptId;
      nativeThreadId?: string;
      providerThreadId?: ProviderThreadId;
    }>,
  ): Parameters<typeof ProviderTurnStart.nativeSessionHasAcceptedTurn>[0] => ({
    attempts: attempts.map((attempt) => ({ providerThreadId, ...attempt })),
    providerTurns: [{ runAttemptId: accepted }],
  });

  expect(
    ProviderTurnStart.nativeSessionHasAcceptedTurn(
      projection([{ id: accepted, nativeThreadId: "native-current" }]),
      providerThread,
    ),
  ).toBe(true);
  // A turn on an earlier native session, an attempt the provider never
  // accepted, and a legacy attempt without a native id do not count.
  expect(
    ProviderTurnStart.nativeSessionHasAcceptedTurn(
      projection([
        { id: accepted, nativeThreadId: "native-replaced" },
        { id: pending, nativeThreadId: "native-current" },
      ]),
      providerThread,
    ),
  ).toBe(false);
  expect(
    ProviderTurnStart.nativeSessionHasAcceptedTurn(projection([{ id: accepted }]), providerThread),
  ).toBe(false);
  // Another provider thread's turn on the same native id is not this one's.
  expect(
    ProviderTurnStart.nativeSessionHasAcceptedTurn(
      projection([
        {
          id: accepted,
          nativeThreadId: "native-current",
          providerThreadId: ProviderThreadId.make("provider-thread-other"),
        },
      ]),
      providerThread,
    ),
  ).toBe(false);
  expect(
    ProviderTurnStart.nativeSessionHasAcceptedTurn(
      projection([{ id: accepted, nativeThreadId: "native-current" }]),
      { ...providerThread, nativeThreadRef: null },
    ),
  ).toBe(false);
});

/**
 * A chat imported from the provider's own history, as the agent-session
 * importer stores it: thread `import:<instance>:<original>`, the original as
 * the provider thread's native session, and the imported transcript as a
 * legacy handoff waiting for the first run.
 */
function makeImportedSessionHarness(input: {
  readonly driver: "codex" | "claudeAgent";
  readonly fork: "ok" | "fail";
  /** A `v1_import` thread another importer wrote, under a plain thread id. */
  readonly legacyThreadId?: boolean;
}) {
  const now = DateTime.makeUnsafe("2026-12-24T12:00:00Z");
  const original = "00000000-0000-4000-8000-00000000a001";
  const forkId = "00000000-0000-4000-8000-00000000b002";
  const freshId = "00000000-0000-4000-8000-00000000c003";
  const driver = ProviderDriverKind.make(input.driver);
  const instanceId = ProviderInstanceId.make(input.driver);
  const threadId = ThreadId.make(
    input.legacyThreadId === true ? "thread-legacy-import" : `import:${input.driver}:${original}`,
  );
  const runId = RunId.make("run-imported-first");
  const rootNodeId = NodeId.make("root-imported-first");
  const attemptId = RunAttemptId.make("attempt-imported-first");
  const providerThreadId = ProviderThreadId.make("provider-thread-imported");
  const providerSessionId = ProviderSessionId.make("provider-session-imported");
  const checkpointScopeId = CheckpointScopeId.make("scope-imported-first");
  const messageId = MessageId.make("message-imported-first");
  const importedItemId = TurnItemId.make("item-imported-history");
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver,
    providerInstanceId: instanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: original, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const legacyHandoff = {
    id: "handoff-legacy-import" as never,
    transferId: null,
    threadId,
    targetRunId: runId,
    fromProviderThreadIds: [],
    toProviderThreadId: providerThreadId,
    coveredRunOrdinals: { from: 1, to: 1 },
    strategy: "manual_context" as const,
    status: "ready" as const,
    summaryMessageId: null,
    summaryText: "Imported history",
    history: {
      messages: [
        {
          role: "user" as const,
          text: "Earlier question",
          threadId,
          runId: null,
          itemId: importedItemId,
          providerThreadId: null,
          status: "completed",
          kind: "user_message",
        },
      ],
      coverage: "Imported history",
      omittedItems: 0,
    },
    createdByProviderInstanceId: null,
    createdAt: now,
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection["contextHandoffs"][number];
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      historyOrigin: "v1_import",
      activeProviderThreadId: providerThreadId,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "model-imported" },
        providerThreadId,
        userMessageId: messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "starting",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: legacyHandoff.id,
      },
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [providerThread],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: "Next question",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      },
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/imported-session",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [legacyHandoff],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  const events: Array<OrchestrationV2DomainEvent> = [];
  const failure = (cause: string) =>
    new ProviderAdapterEventStreamError({ driver, providerSessionId, cause });
  const forkThread = vi.fn(
    (fork: {
      readonly sourceProviderThread: OrchestrationV2ThreadProjection["providerThreads"][number];
      readonly importedSession?: true;
    }) =>
      input.fork === "fail"
        ? Effect.fail(failure("source session is gone"))
        : Effect.succeed({
            ...fork.sourceProviderThread,
            // Codex names a new row for its fork; the start keeps this one.
            ...(input.driver === "codex" ? { id: ProviderThreadId.make("codex-fork-row") } : {}),
            nativeThreadRef: { driver, nativeId: forkId, strength: "strong" as const },
            ...(input.driver === "claudeAgent"
              ? {
                  nativeMetadata: {
                    ...fork.sourceProviderThread.nativeMetadata,
                    forkSourceNativeId:
                      fork.sourceProviderThread.nativeMetadata?.forkSourceNativeId ?? original,
                  },
                }
              : {}),
          }),
  );
  const resumeThread = vi.fn(
    (resume: {
      readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number];
    }) => Effect.succeed(resume.providerThread),
  );
  const ensureThread = vi.fn(
    (ensure: {
      readonly existingProviderThread?: OrchestrationV2ThreadProjection["providerThreads"][number];
    }) =>
      Effect.succeed({
        ...ensure.existingProviderThread!,
        nativeThreadRef: { driver, nativeId: freshId, strength: "strong" as const },
      }),
  );
  const session = {
    driver,
    providerSession: {
      id: providerSessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/tmp/imported-session",
      model: null,
      capabilities: CodexProviderCapabilitiesV2,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
    forkThread,
    resumeThread,
    ensureThread,
    startTurn: () => Effect.void,
    subscribeEvents: Effect.succeed({ events: Stream.never, close: Effect.void }),
  };
  const open = vi.fn((_open: { readonly initialNativeThreadId?: string }) =>
    Effect.succeed(session as never),
  );
  // What was committed when the turn was handed over for delivery.
  const committedAtDelivery: Array<ReadonlyArray<OrchestrationV2DomainEvent>> = [];
  const startRootRun = vi.fn((_start: RunExecutionService.RunExecutionServiceV2StartRootRunInput) =>
    Effect.sync(() => {
      committedAtDelivery.push([...events]);
    }),
  );
  const prepareProviderHandoff = vi.fn(
    (prepare: { readonly strategy: string; readonly targetRunId: RunId }) =>
      Effect.succeed({
        ...legacyHandoff,
        id: "handoff-resume-fallback" as never,
        strategy: prepare.strategy,
        targetRunId: prepare.targetRunId,
      } as never),
  );
  const write = (incoming: ReadonlyArray<OrchestrationV2DomainEvent>) => {
    for (const event of incoming) {
      expect(isDomainEvent(event)).toBe(true);
      events.push(event);
      projection = ProjectionStore.applyToProjection(projection, event);
    }
  };
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(NodePath.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerConfig.ServerConfig, {
          baseDir: "/tmp/provider-turn-start-data",
        } as never),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({ prepareProviderHandoff }),
        Layer.mock(EventSink.EventSinkV2)({
          write: ({ events: incoming }) =>
            Effect.sync(() => {
              write(incoming);
              return { storedEvents: [] } as never;
            }),
          writeIfRunCurrent: ({ events: incoming, activeAttemptId, expectedStatus }) =>
            Effect.sync(() => {
              const current = projection.runs.find((candidate) => candidate.id === runId);
              const committed =
                current?.activeAttemptId === activeAttemptId && current.status === expectedStatus;
              if (committed) write(incoming);
              return { committed, storedEvents: [] };
            }),
        }),
        IdAllocator.layer,
        FileSystem.layerNoop({}),
        Layer.mock(GitWorkflow.GitWorkflowService)({}),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeed(Option.none()),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () => Effect.succeed(null),
          getTurnStartContext: () => Effect.sync(() => ({ ...projection, hasConversation: true })),
          getRuntimeRecoveryProjection: () =>
            Effect.sync(() => ({ ...projection, hasConversation: true })),
          getTurnStartHistory: () => Effect.succeed([]),
          getThreadRecords: () => Effect.sync(() => projection as never),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ open: open as never }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({ startRootRun }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: () =>
            Effect.succeed({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: null,
            } as never),
        }),
      ),
    ),
  );
  return {
    original,
    forkId,
    freshId,
    providerThreadId,
    legacyHandoffId: legacyHandoff.id,
    open,
    forkThread,
    resumeThread,
    ensureThread,
    prepareProviderHandoff,
    startRootRun,
    committedAtDelivery,
    events,
    projection: () => projection,
    editProjection: (
      edit: (value: OrchestrationV2ThreadProjection) => OrchestrationV2ThreadProjection,
    ) => {
      projection = edit(projection);
    },
    /**
     * The first message ended after its start committed; the next start
     * retries it. The adapter writes a turn row when the process opens, so a
     * rejected fork leaves one too.
     */
    failAndRetry: (turnStatus?: "running" | "failed" | "completed") => {
      projection = {
        ...projection,
        runs: projection.runs.map((run) => ({ ...run, status: "starting" as const })),
        attempts: projection.attempts.map((attempt) => ({
          ...attempt,
          status: "pending" as const,
        })),
        providerTurns:
          turnStatus === undefined
            ? projection.providerTurns
            : [
                ...projection.providerTurns,
                {
                  id: ProviderTurnId.make(
                    `provider-turn-imported-${projection.providerTurns.length}`,
                  ),
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: projection.providerTurns.length + 1,
                  status: turnStatus,
                  startedAt: now,
                  completedAt: turnStatus === "running" ? null : now,
                },
              ],
      };
    },
    /** The Orchestrator prepares the import handoff again while no run completed. */
    prepareImportHandoffAgain: () => {
      projection = {
        ...projection,
        contextHandoffs: [
          ...projection.contextHandoffs,
          { ...legacyHandoff, id: "handoff-legacy-import-again" as never },
        ],
      };
    },
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layer)),
  };
}

const providerThreadUpdates = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  events.flatMap((event) => (event.type === "provider-thread.updated" ? [event.payload] : []));

effectIt.effect("forks an imported Codex session once and never resumes the original", () =>
  Effect.gen(function* () {
    const harness = makeImportedSessionHarness({ driver: "codex", fork: "ok" });
    yield* harness.start;
    expect(harness.forkThread).toHaveBeenCalledOnce();
    expect(harness.forkThread.mock.calls[0]?.[0]).toMatchObject({
      sourceProviderThread: { nativeThreadRef: { nativeId: harness.original } },
      importedSession: true,
    });
    expect(harness.forkThread.mock.calls[0]?.[0]).not.toHaveProperty("providerTurnId");
    expect(harness.resumeThread).not.toHaveBeenCalled();
    // The fork's native session is committed on the same row before delivery.
    const [committed] = harness.committedAtDelivery;
    expect(providerThreadUpdates(committed!).at(-1)).toMatchObject({
      id: harness.providerThreadId,
      nativeThreadRef: { nativeId: harness.forkId },
    });
    // The fork holds the imported history, so it is not sent beside it.
    const legacy = harness
      .projection()
      .contextHandoffs.find((h) => h.id === harness.legacyHandoffId);
    expect(legacy?.delivery).toMatchObject({ nativeThreadId: harness.forkId, status: "injected" });

    // A retry after a failed first message resumes the fork.
    harness.failAndRetry();
    harness.prepareImportHandoffAgain();
    yield* harness.start;
    expect(harness.forkThread).toHaveBeenCalledOnce();
    expect(harness.resumeThread).toHaveBeenCalledOnce();
    expect(harness.resumeThread.mock.calls[0]?.[0].providerThread.nativeThreadRef?.nativeId).toBe(
      harness.forkId,
    );
    // The fork already holds the history: the second import handoff is held too,
    // and no empty handoff wrapper reaches the prompt.
    const again = harness
      .projection()
      .contextHandoffs.find((h) => (h.id as string) === "handoff-legacy-import-again");
    expect(again?.delivery).toMatchObject({ nativeThreadId: harness.forkId, status: "injected" });
    expect(harness.startRootRun.mock.calls[1]?.[0].message.text).not.toContain("Context handoff");
  }),
);

effectIt.effect("still sends the import history a budget-limited delivery left out", () =>
  Effect.gen(function* () {
    const harness = makeImportedSessionHarness({ driver: "codex", fork: "ok" });
    yield* harness.start;
    // The session got item A of the history; item B did not fit and was left out.
    const legacy = harness
      .projection()
      .contextHandoffs.find((h) => h.id === harness.legacyHandoffId)!;
    const itemA = legacy.history!.messages[0]!;
    const itemB = {
      ...itemA,
      itemId: TurnItemId.make("item-imported-later"),
      text: "Later imported answer",
    };
    harness.editProjection((projection) => ({
      ...projection,
      contextHandoffs: [
        ...projection.contextHandoffs.map((handoff) =>
          handoff.id === legacy.id
            ? {
                ...handoff,
                delivery: {
                  nativeThreadId: harness.forkId,
                  status: "injected" as const,
                  itemIds: [itemA.itemId],
                  omittedItemIds: [itemB.itemId],
                },
              }
            : handoff,
        ),
        {
          ...legacy,
          id: "handoff-legacy-import-again" as never,
          delivery: undefined,
          history: { ...legacy.history!, messages: [itemA, itemB] },
        },
      ],
    }));
    harness.failAndRetry();
    yield* harness.start;
    expect(harness.resumeThread).toHaveBeenCalledOnce();
    const again = harness
      .projection()
      .contextHandoffs.find((h) => (h.id as string) === "handoff-legacy-import-again");
    // Not taken as held: the handoff is left to the delivery, whose per-item
    // deduplication sends B and skips A (ContextHandoffBudget.test.ts).
    expect(again?.delivery).toBeUndefined();
    expect(
      importHistoryInSession({
        handoffs: harness.projection().contextHandoffs,
        pending: [again!],
        providerThreadId: harness.providerThreadId,
        nativeId: harness.forkId,
      }),
    ).toBe(false);
    // Once the session holds B too, a handoff of A and B is held whole.
    expect(
      importHistoryInSession({
        handoffs: harness.projection().contextHandoffs.map((handoff) =>
          handoff.id === legacy.id
            ? {
                ...handoff,
                delivery: {
                  nativeThreadId: harness.forkId,
                  status: "injected" as const,
                  itemIds: [itemA.itemId, itemB.itemId],
                },
              }
            : handoff,
        ),
        pending: [again!],
        providerThreadId: harness.providerThreadId,
        nativeId: harness.forkId,
      }),
    ).toBe(true);
  }),
);

effectIt.effect("starts fresh with the history summary when the imported session cannot fork", () =>
  Effect.gen(function* () {
    const harness = makeImportedSessionHarness({ driver: "codex", fork: "fail" });
    yield* harness.start;
    expect(harness.resumeThread).not.toHaveBeenCalled();
    expect(harness.ensureThread).toHaveBeenCalledOnce();
    expect(harness.ensureThread.mock.calls[0]?.[0].existingProviderThread?.nativeThreadRef).toBe(
      null,
    );
    expect(harness.prepareProviderHandoff.mock.calls[0]?.[0].strategy).toBe("full_thread_summary");
    expect(providerThreadUpdates(harness.committedAtDelivery[0]!).at(-1)).toMatchObject({
      id: harness.providerThreadId,
      nativeThreadRef: { nativeId: harness.freshId },
    });
    // The fresh session gets the imported history, so nothing marks it held.
    const legacy = harness
      .projection()
      .contextHandoffs.find((h) => h.id === harness.legacyHandoffId);
    expect(legacy?.delivery).toBeUndefined();
  }),
);

effectIt.effect("resumes a v1_import thread that no agent-session import wrote", () =>
  Effect.gen(function* () {
    const harness = makeImportedSessionHarness({
      driver: "codex",
      fork: "ok",
      legacyThreadId: true,
    });
    yield* harness.start;
    expect(harness.forkThread).not.toHaveBeenCalled();
    expect(harness.resumeThread).toHaveBeenCalledOnce();
  }),
);

effectIt.effect("persists an imported Claude fork's new id and source before delivery", () =>
  Effect.gen(function* () {
    const harness = makeImportedSessionHarness({ driver: "claudeAgent", fork: "ok" });
    yield* harness.start;
    expect(providerThreadUpdates(harness.committedAtDelivery[0]!).at(-1)).toMatchObject({
      id: harness.providerThreadId,
      nativeThreadRef: { nativeId: harness.forkId },
      nativeMetadata: { forkSourceNativeId: harness.original },
    });
    // No turn was accepted on the fork: the retry prepares the same fork
    // again, carrying the source to the session, and never resumes.
    harness.failAndRetry();
    yield* harness.start;
    expect(harness.resumeThread).not.toHaveBeenCalled();
    expect(harness.forkThread).toHaveBeenCalledTimes(2);
    expect(harness.forkThread.mock.calls[1]?.[0].sourceProviderThread).toMatchObject({
      nativeThreadRef: { nativeId: harness.forkId },
      nativeMetadata: { forkSourceNativeId: harness.original },
    });
    expect(harness.open.mock.calls[1]?.[0].initialNativeThreadId).toBe(harness.original);
  }),
);

effectIt.effect(
  "prepares an imported Claude fork again after a rejected fork left a turn row",
  () =>
    Effect.gen(function* () {
      const harness = makeImportedSessionHarness({ driver: "claudeAgent", fork: "ok" });
      yield* harness.start;
      // The CLI rejected the fork after the adapter recorded the open.
      harness.failAndRetry("failed");
      yield* harness.start;
      harness.failAndRetry("running");
      yield* harness.start;
      expect(harness.resumeThread).not.toHaveBeenCalled();
      expect(harness.forkThread).toHaveBeenCalledTimes(3);
      expect(harness.open.mock.calls[2]?.[0].initialNativeThreadId).toBe(harness.original);
    }),
);

effectIt.effect(
  "resumes an imported Claude fork once a turn on it completed, without the source",
  () =>
    Effect.gen(function* () {
      const harness = makeImportedSessionHarness({ driver: "claudeAgent", fork: "ok" });
      yield* harness.start;
      harness.failAndRetry("completed");
      yield* harness.start;
      expect(harness.forkThread).toHaveBeenCalledOnce();
      expect(harness.resumeThread).toHaveBeenCalledOnce();
      const resumed = harness.resumeThread.mock.calls[0]?.[0].providerThread;
      expect(resumed?.nativeThreadRef?.nativeId).toBe(harness.forkId);
      expect(resumed?.nativeMetadata?.forkSourceNativeId).toBeUndefined();
      expect(harness.open.mock.calls[1]?.[0].initialNativeThreadId).toBe(harness.forkId);
      // The commit drops the source, so later starts and switches resume the fork.
      expect(
        providerThreadUpdates(harness.committedAtDelivery[1]!).at(-1)?.nativeMetadata
          ?.forkSourceNativeId,
      ).toBeUndefined();
    }),
);

it("forks an imported session until its fork completed a turn, a fork of a fork too", () => {
  const original = "00000000-0000-4000-8000-00000000d004";
  const fork = "00000000-0000-4000-8000-00000000e005";
  const thread = (id: string) => ({ id: ThreadId.make(id), historyOrigin: "v1_import" as const });
  const ref = (nativeId: string) => ({
    driver: ProviderDriverKind.make("claudeAgent"),
    nativeId,
    strength: "strong" as const,
  });
  const pendingFork = {
    nativeThreadRef: ref(fork),
    nativeMetadata: { forkSourceNativeId: original },
  };
  const decide = (
    id: string,
    providerThread: Parameters<typeof importedSessionToFork>[0]["providerThread"],
  ) => importedSessionToFork({ thread: thread(id), providerThread });
  expect(decide(`import:claudeAgent:${original}`, { nativeThreadRef: ref(original) })).toBe(true);
  // An account's fork imported by another account is just another import.
  expect(decide(`import:claudeAgent:${fork}`, { nativeThreadRef: ref(fork) })).toBe(true);
  expect(decide(`import:claudeAgent:${original}`, pendingFork)).toBe(true);
  expect(decide(`import:codex:${original}`, { nativeThreadRef: ref(fork) })).toBe(false);
  expect(decide("thread-legacy", { nativeThreadRef: ref(original) })).toBe(false);
  expect(decide(`import:claudeAgent:${original}`, { nativeThreadRef: null })).toBe(false);
  expect(
    importedSessionToFork({
      thread: { id: ThreadId.make(`import:claudeAgent:${original}`) },
      providerThread: { nativeThreadRef: ref(original) },
    }),
  ).toBe(false);

  // Only a completed turn on the fork settles it, on whichever row ran it.
  const attemptOnFork = RunAttemptId.make("attempt-on-fork");
  const turns = (status: "running" | "failed" | "completed") => ({
    attempts: [
      { id: RunAttemptId.make("attempt-on-original"), nativeThreadId: original },
      { id: attemptOnFork, nativeThreadId: fork },
    ],
    providerTurns: [{ runAttemptId: attemptOnFork, status }],
  });
  expect(settleImportFork(turns("running"), pendingFork)).toBe(pendingFork);
  expect(settleImportFork(turns("failed"), pendingFork)).toBe(pendingFork);
  const settled = settleImportFork(turns("completed"), pendingFork);
  expect(settled?.nativeMetadata?.forkSourceNativeId).toBeUndefined();
  expect(decide(`import:claudeAgent:${original}`, settled!)).toBe(false);
  expect(settleImportFork(turns("completed"), undefined)).toBeUndefined();
});

it("marks only the importer's history as held by the fork", () => {
  const now = DateTime.makeUnsafe("2026-12-24T12:00:00Z");
  const base = {
    transferId: null,
    fromProviderThreadIds: [],
    strategy: "manual_context",
    status: "ready",
    createdByProviderInstanceId: null,
    history: { messages: [], coverage: "", omittedItems: 0 },
  };
  const handoffs = [
    { ...base, id: "imported-history" },
    // A subagent result names its source thread and instance.
    {
      ...base,
      id: "subagent-result",
      fromProviderThreadIds: [ProviderThreadId.make("child")],
      createdByProviderInstanceId: ProviderInstanceId.make("claudeAgent"),
      history: undefined,
    },
    // A manual handoff carries no history.
    { ...base, id: "manual", history: undefined },
  ] as unknown as ReadonlyArray<OrchestrationV2ThreadProjection["contextHandoffs"][number]>;
  expect(
    importHistoryHeldByFork({ handoffs, forkNativeId: "fork", holdsOmitted: true, now }).map(
      (handoff) => handoff.id,
    ),
  ).toEqual(["imported-history"]);
});

it("does not credit a session that is not a fork with the history items left out", () => {
  const now = DateTime.makeUnsafe("2026-12-24T12:00:00Z");
  const providerThreadId = ProviderThreadId.make("thread");
  const message = (itemId: string) => ({ itemId });
  const handoff = (id: string, messages: ReadonlyArray<string>, omitted: ReadonlyArray<string>) =>
    ({
      id,
      transferId: null,
      fromProviderThreadIds: [],
      toProviderThreadId: providerThreadId,
      strategy: "manual_context",
      status: "ready",
      createdByProviderInstanceId: null,
      history: {
        messages: messages.map(message),
        coverage: "",
        omittedItems: omitted.length,
        omittedItemIds: omitted,
      },
    }) as unknown as OrchestrationV2ThreadProjection["contextHandoffs"][number];
  const inSession = (
    handoffs: ReadonlyArray<OrchestrationV2ThreadProjection["contextHandoffs"][number]>,
    pending: OrchestrationV2ThreadProjection["contextHandoffs"][number],
  ) =>
    importHistoryInSession({ handoffs, pending: [pending], providerThreadId, nativeId: "fresh" });
  // 1. A fresh session received only A.
  const first = {
    ...handoff("first", ["A"], ["B"]),
    delivery: { nativeThreadId: "fresh", status: "injected" as const, itemIds: ["A"] },
  } as unknown as OrchestrationV2ThreadProjection["contextHandoffs"][number];
  // 2. A replacement with A in its messages and B left out is covered, and held.
  const second = handoff("second", ["A"], ["B"]);
  expect(inSession([first, second], second)).toBe(true);
  const [held] = importHistoryHeldByFork({
    handoffs: [second],
    forkNativeId: "fresh",
    holdsOmitted: false,
    now,
  });
  expect(held?.delivery?.itemIds).toEqual(["A"]);
  // 3. A later handoff with both messages is still sent: B never reached the session.
  const third = handoff("third", ["A", "B"], []);
  expect(inSession([first, held!, third], third)).toBe(false);
  // A real fork copies the whole original, B included.
  const [forked] = importHistoryHeldByFork({
    handoffs: [second],
    forkNativeId: "fresh",
    holdsOmitted: true,
    now,
  });
  expect(inSession([first, forked!, third], third)).toBe(true);
});
