// @effect-diagnostics nodeBuiltinImport:off - one disposable folder for a handoff record.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@specweave-studio/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { expect, it } from "@effect/vitest";
import * as ServerConfig from "../../../config.ts";
import * as WorkGrants from "../../../fleet/WorkGrants.ts";
import { unscopedGrant } from "../../../fleet/workGrantPolicy.ts";
import { openContinuation } from "../../../handoff/HandoffContextStore.ts";
import { HandoffMode } from "../../../handoff/HandoffMode.ts";
import { EMPTY_HANDOFF_DOCUMENT, emptyThreadRecord } from "../../../handoff/handoffState.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as Threads from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { layer as handlers } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

const cases = [
  {
    name: "code caller cannot merge a personal fork into Persi",
    caller: "code",
    parent: "aide",
    source: "aide",
    denied: true,
  },
  {
    name: "Persi cannot merge a code fork into its project",
    caller: "aide",
    parent: "code",
    source: "code",
    denied: true,
  },
  {
    name: "code caller cannot import a personal source into code",
    caller: "code",
    parent: "code",
    source: "aide",
    denied: true,
  },
  {
    name: "Persi cannot import a code source into Persi",
    caller: "aide",
    parent: "aide",
    source: "code",
    denied: true,
  },
  {
    name: "same personal project can merge its own fork",
    caller: "aide",
    parent: "aide",
    source: "aide",
    denied: false,
  },
  {
    name: "same code project can merge its own fork",
    caller: "code",
    parent: "code",
    source: "code",
    denied: false,
  },
  {
    name: "code-to-code coordination remains available",
    caller: "other",
    parent: "code",
    source: "code",
    denied: false,
  },
  {
    name: "external client can merge a personal fork",
    caller: undefined,
    parent: "aide",
    source: "aide",
    denied: false,
  },
];
for (const testCase of cases) {
  it.effect(testCase.name, () => {
    const callerId = ThreadId.make("caller");
    const parentId = ThreadId.make("parent");
    const forkId = ThreadId.make("fork");
    const shell = (id: ThreadId) => ({
      ...liveThreadShell(id),
      ...(testCase.caller === undefined ? { runtimeMode: "approval-required" as const } : {}),
      projectId: ProjectId.make(
        id === callerId ? testCase.caller! : id === parentId ? testCase.parent : testCase.source,
      ),
      ...(id === forkId ? { parentThreadId: parentId, relationshipToParent: "fork" as const } : {}),
    });
    const dispatched: unknown[] = [];
    const services = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeed(
            Option.some({
              workspaceSettings: { kind: id === "aide" ? "personal" : "code" },
            } as never),
          ),
      }),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("test"),
        requestNamespace: "test",
        issuedAt: 1,
        capabilities: new Set(["orchestration" as const]),
        client: undefined,
        thread:
          testCase.caller === undefined
            ? undefined
            : {
                threadId: callerId,
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerSessionId: "test",
              },
      }),
      Layer.mock(Threads.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(shell(id)),
        getProjectThreadRecords: ((input: { threadId: ThreadId }) =>
          Effect.succeed({ thread: shell(input.threadId), messages: [], runs: [] })) as never,
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command);
            return { sequence: 1 } as never;
          }),
      }),
      Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
    );
    return Effect.gen(function* () {
      const toolkit = yield* ThreadToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(handlers)),
      );
      const output = yield* toolkit
        .handle("studio_thread_merge_back", {
          sourceThreadId: forkId,
          targetThreadId: parentId,
          sourcePoint: { type: "latest_stable" },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      const result = Array.from(output).at(-1)?.result;
      if (testCase.denied) {
        expect(result).toMatchObject({ code: "capability_denied" });
        expect(dispatched).toEqual([]);
      } else {
        expect(result).toMatchObject({ sequence: 1, targetThreadId: parentId });
        expect(dispatched).toMatchObject([
          { type: "thread.merge_back", sourceThreadId: forkId, targetThreadId: parentId },
        ]);
      }
    }).pipe(Effect.provide(services));
  });
}

it.effect(
  "blocks code threads and remote coordinators from reading personal assistant threads",
  () => {
    const codeCallerId = ThreadId.make("code-caller");
    const personalThreadId = ThreadId.make("personal-thread");
    const codeThreadId = ThreadId.make("code-thread");
    const personalShell = {
      ...liveThreadShell(personalThreadId),
      projectId: ProjectId.make("aide"),
    };
    const codeShell = { ...liveThreadShell(codeThreadId), projectId: ProjectId.make("code") };
    const codeCallerShell = { ...liveThreadShell(codeCallerId), projectId: ProjectId.make("code") };
    const byId = new Map([
      [codeCallerId, codeCallerShell],
      [personalThreadId, personalShell],
      [codeThreadId, codeShell],
    ]);
    const baseServices = Layer.mergeAll(
      NodeCrypto.layer,
      Layer.mock(ProjectService.ProjectService)({
        snapshot: Effect.succeed({
          projects: ["aide", "code"].map((id) => ({
            id: ProjectId.make(id),
            deletedAt: null,
            workspaceSettings: { kind: id === "aide" ? "personal" : "code" },
          })),
          updatedAt: "2026-11-23T00:00:00.000Z",
        } as never),
        getById: (id) =>
          Effect.succeed(
            Option.some({
              workspaceSettings: { kind: id === "aide" ? "personal" : "code" },
            } as never),
          ),
      }),
      Layer.mock(Threads.ThreadManagementService)({
        getThreadShell: (id) => Effect.succeed(byId.get(id) ?? null),
        getProjectThreadRecords: ((asked: { threadId: ThreadId }) =>
          Effect.succeed({ thread: byId.get(asked.threadId) })) as never,
      }),
      Layer.mock(ThreadSearch.ThreadSearch)({
        search: () =>
          Effect.succeed({
            matches: [
              {
                threadId: personalThreadId,
                projectId: ProjectId.make("aide"),
                title: "Personal secret",
                source: "user" as const,
                snippet: "secret",
                messageCreatedAt: "2026-11-23T00:00:00.000Z",
              },
              {
                threadId: codeThreadId,
                projectId: ProjectId.make("code"),
                title: "Code task",
                source: "user" as const,
                snippet: "task",
                messageCreatedAt: "2026-11-23T00:00:00.000Z",
              },
            ],
            truncated: false,
          } as never),
      }),
      Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
    );
    const runWith = (scope: McpInvocationContext.McpInvocationScope) =>
      Effect.gen(function* () {
        const toolkit = yield* ThreadToolkit.pipe(
          Effect.provide(McpToolAccess.HandlersLayer.layer(handlers)),
        );
        const search = yield* toolkit
          .handle("studio_thread_search", { query: "secret" })
          .pipe(Stream.unwrap, Stream.runCollect);
        const cfg = yield* toolkit
          .handle("studio_thread_configuration", { threadId: personalThreadId })
          .pipe(Stream.unwrap, Stream.runCollect);
        const queue = yield* toolkit
          .handle("studio_queue_list", { threadId: personalThreadId })
          .pipe(Stream.unwrap, Stream.runCollect);
        const pending = yield* toolkit
          .handle("studio_pending_request_list", { threadId: personalThreadId })
          .pipe(Stream.unwrap, Stream.runCollect);
        const record = yield* toolkit
          .handle("studio_handoff_context", { threadId: personalThreadId })
          .pipe(Stream.unwrap, Stream.runCollect);
        const ungranted = yield* toolkit
          .handle("studio_handoff_context", { threadId: codeThreadId })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            // A grant from another machine that covers no project here.
            Effect.provideService(WorkGrants.WorkGrants, {
              ...(WorkGrants.WorkGrants.defaultValue() as WorkGrants.WorkGrantsShape),
              enabled: true,
              forClient: () =>
                Effect.succeed({
                  ...unscopedGrant(EnvironmentId.make("peer")),
                  projects: { kind: "listed" as const, projectIds: [] },
                }),
            }),
          );
        return {
          record: record.at(-1)?.result,
          ungranted: ungranted.at(-1)?.result,
          search: search.at(-1)?.result,
          cfg: cfg.at(-1)?.result,
          queue: queue.at(-1)?.result,
          pending: pending.at(-1)?.result,
        };
      }).pipe(
        Effect.provide(
          Layer.merge(
            baseServices,
            Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
          ),
        ),
      );
    return Effect.gen(function* () {
      const asCode = yield* runWith({
        environmentId: EnvironmentId.make("test"),
        requestNamespace: "test",
        issuedAt: 1,
        capabilities: new Set(["orchestration" as const]),
        client: undefined,
        thread: {
          threadId: codeCallerId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: "test",
        },
      });
      expect(asCode.search).toMatchObject({ matches: [{ threadId: codeThreadId }] });
      expect(asCode.cfg).toMatchObject({ code: "capability_denied" });
      expect(asCode.queue).toMatchObject({ code: "capability_denied" });
      expect(asCode.pending).toMatchObject({ code: "capability_denied" });
      expect(asCode.record).toMatchObject({ code: "capability_denied" });

      const asRemoteCoordinator = yield* runWith({
        environmentId: EnvironmentId.make("test"),
        requestNamespace: "test",
        issuedAt: 1,
        capabilities: new Set(["orchestration" as const]),
        client: {
          sessionId: "peer-coord",
          label: "Peer",
          access: "read-only",
          principal: { kind: "coordinator", environmentId: EnvironmentId.make("peer") },
        },
        thread: undefined,
      });
      expect(asRemoteCoordinator.search).toMatchObject({ matches: [{ threadId: codeThreadId }] });
      expect(asRemoteCoordinator.cfg).toMatchObject({ code: "outside_grant_scope" });
      expect(asRemoteCoordinator.queue).toMatchObject({ code: "outside_grant_scope" });
      expect(asRemoteCoordinator.pending).toMatchObject({ code: "outside_grant_scope" });
      expect(asRemoteCoordinator.record).toMatchObject({ code: "outside_grant_scope" });
      expect(asRemoteCoordinator.ungranted).toMatchObject({ code: "outside_grant_scope" });
    });
  },
);

it.effect("gives a thread its own handoff record in pages, and no other thread's", () => {
  const mine = ThreadId.make("continued");
  const other = ThreadId.make("other");
  const projectId = ProjectId.make("code");
  const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "swc-handoff-record-"));
  const text = "Every step of the report. ".repeat(400);
  const scope = {
    environmentId: EnvironmentId.make("test"),
    requestNamespace: "test",
    issuedAt: 1,
    capabilities: new Set(["orchestration" as const]),
    client: undefined,
    thread: {
      threadId: mine,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerSessionId: "test",
    },
  };
  return Effect.gen(function* () {
    const opening = yield* Effect.promise(() =>
      openContinuation(stateDir, EMPTY_HANDOFF_DOCUMENT, {
        threadId: mine,
        resume: true,
        request: { reason: "handoff", epoch: 2 },
        detail: { transcript: [] },
        replica: {
          sourceEnvironmentId: EnvironmentId.make("env-a"),
          sourceLabel: "Laptop",
          sourceThreadId: ThreadId.make("source"),
          checkpoint: {
            sequence: 4,
            createdAt: "2026-11-19T14:00:00.000Z",
            branch: "main",
            commit: "a".repeat(40),
            runEnding: "handoff",
            skipped: [],
            sideEffects: [],
            note: { done: text, next: "", openQuestions: "", createdAt: "" },
          },
        } as never,
      }),
    );
    const read = (thread: ThreadId, input: Record<string, unknown>) =>
      Effect.gen(function* () {
        const toolkit = yield* ThreadToolkit.pipe(
          Effect.provide(McpToolAccess.HandlersLayer.layer(handlers)),
        );
        const output = yield* toolkit
          .handle("studio_handoff_context", input)
          .pipe(Stream.unwrap, Stream.runCollect);
        return output.at(-1)?.result;
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeed(Option.some({ workspaceSettings: { kind: "code" } } as never)),
            }),
            Layer.mock(Threads.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed({ ...liveThreadShell(id), projectId }),
              getProjectThreadRecords: ((asked: { threadId: ThreadId }) =>
                Effect.succeed({
                  thread: { ...liveThreadShell(asked.threadId), projectId },
                })) as never,
            }),
            Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
            Layer.succeed(ServerConfig.ServerConfig, { stateDir } as never),
            Layer.succeed(HandoffMode, {
              document: Effect.succeed({
                ...EMPTY_HANDOFF_DOCUMENT,
                threads: { [mine]: { ...emptyThreadRecord(projectId), ...opening.saved } },
              }),
            } as never),
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              ...scope,
              thread: { ...scope.thread, threadId: thread },
            }),
          ),
        ),
      );
    const first = yield* read(mine, { maxChars: 500 });
    expect(first).toMatchObject({
      threadId: mine,
      source: { machineLabel: "Laptop", threadId: "source", checkpoint: 4, epoch: 2 },
      offset: 0,
      nextOffset: 500,
    });
    const rest = yield* read(mine, { threadId: mine, offset: 500, maxChars: 20_000 });
    expect(rest).toMatchObject({ offset: 500, nextOffset: null });
    const joined = [first, rest].map((page) => (page as { text: string }).text).join("");
    expect(joined).toContain(text);
    // Another thread neither reads it by name nor has one of its own.
    expect(yield* read(other, { threadId: mine })).toMatchObject({ code: "capability_denied" });
    expect(yield* read(other, {})).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(stateDir, { recursive: true, force: true }))),
  );
});
