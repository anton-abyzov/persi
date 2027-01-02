import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as RemoteWorkers from "../fleet/RemoteWorkers.ts";
import * as WorkGrants from "../fleet/WorkGrants.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { projectFixture } from "../project/ProjectWorkspace.testkit.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { layer as threadHandlers } from "./toolkits/thread/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

const projectId = ProjectId.make("project-1");
const codex = ProviderInstanceId.make("codex");
const threadId = ThreadId.make("internal-full-access-thread");
const project = projectFixture(projectId, {
  title: "Project",
  defaultModelSelection: { instanceId: codex, model: "gpt-5" } as never,
});

const outsideClientScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-1"),
  requestNamespace: "client:external",
  thread: undefined,
  client: {
    sessionId: "sess-1",
    principal: { kind: "device", id: "sess-1" },
    label: "External Bot",
    access: "full-access",
  },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const internalThreadScope = (
  runtimeMode: "full-access" | "auto",
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-1"),
  requestNamespace: `thread:${threadId}`,
  thread: {
    threadId,
    providerInstanceId: codex,
    providerSessionId: `ps:${runtimeMode}`,
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
});

const makeOrchestratorWorld = (options?: {
  readonly existingCheck?: { readonly command: string } | null;
  readonly threadRuntimeMode?: "full-access" | "auto";
}) => {
  const saved: Array<ScheduledTaskUpsertInput> = [];
  const existing = {
    id: ScheduledTaskId.make("task-1"),
    projectId,
    title: "Existing routine",
    prompt: "Check health",
    enabled: true,
    schedule: { type: "interval", everyMs: 3_600_000 },
    check: options?.existingCheck ?? null,
    threadId: null,
    ownThread: true,
    workspaceStrategy: { type: "root" },
    runtimeMode: "full-access",
    interactionMode: "default",
    nextRunAt: null,
    lastRunStatus: "never",
  };
  const threadRuntimeMode = options?.threadRuntimeMode ?? "full-access";
  const layer = OrchestratorMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed({
              ...liveThreadShell(id),
              projectId,
              runtimeMode: threadRuntimeMode,
              interactionMode: "default",
            }),
          listProjectThreads: () => Effect.succeed([]),
          getThreadRecords: (id) =>
            Effect.succeed({
              thread: {
                ...liveThreadShell(id),
                projectId,
                runtimeMode: threadRuntimeMode,
                interactionMode: "default",
              },
              messages: [],
              runs: [],
              turnItems: [],
              subagents: [],
              pendingRequests: [],
              checkpoints: [],
              proposedPlans: [],
              activities: [],
            } as never),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          list: () => Effect.succeed({ tasks: [existing] } as never),
          upsert: (input) =>
            Effect.sync(() => {
              saved.push(input);
              return { task: { ...existing, ...input, threadId: input.threadId ?? null } } as never;
            }),
        } satisfies Partial<ScheduledTaskService.ScheduledTaskService["Service"]>),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
        NodeCrypto.layer,
        Layer.mock(RemoteWorkers.RemoteWorkers)({ enabled: false }),
        Layer.mock(WorkGrants.WorkGrants)({ enabled: false }),
      ),
    ),
  );
  return { layer, saved };
};

describe("outside MCP clients cannot configure or run check: shell commands (2154 T-02)", () => {
  it.effect("refuses schedule_task with check: from an outside full-access client", () => {
    const world = makeOrchestratorWorld();
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const exit = yield* Effect.exit(
        service.scheduleTask(outsideClientScope, {
          projectId,
          prompt: "Run maintenance",
          schedule: { type: "manual" },
          check: { command: "true" },
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(world.saved).toHaveLength(0);
    }).pipe(Effect.provide(world.layer));
  });

  it.effect(
    "refuses update_scheduled_task adding check: or enabling a checked routine from an outside client",
    () => {
      const world = makeOrchestratorWorld({ existingCheck: { command: "true" } });
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;

        // Adding/replacing check: refused.
        const addCheck = yield* Effect.exit(
          service.updateScheduledTask(outsideClientScope, {
            scheduledTaskId: ScheduledTaskId.make("task-1"),
            check: { command: "true" },
          }),
        );
        expect(Exit.isFailure(addCheck)).toBe(true);

        // Rescheduling or enabling an already-checked routine: refused.
        const enableChecked = yield* Effect.exit(
          service.updateScheduledTask(outsideClientScope, {
            scheduledTaskId: ScheduledTaskId.make("task-1"),
            enabled: true,
          }),
        );
        expect(Exit.isFailure(enableChecked)).toBe(true);

        // Disabling or clearing check: allowed.
        yield* service.updateScheduledTask(outsideClientScope, {
          scheduledTaskId: ScheduledTaskId.make("task-1"),
          check: null,
          enabled: false,
        });
        expect(world.saved).toHaveLength(1);
      }).pipe(Effect.provide(world.layer));
    },
  );

  it.effect(
    "retains check: for trusted internal full-access threads and still refuses auto threads",
    () => {
      const fullWorld = makeOrchestratorWorld({ threadRuntimeMode: "full-access" });
      const autoWorld = makeOrchestratorWorld({ threadRuntimeMode: "auto" });
      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.scheduleTask(internalThreadScope("full-access"), {
            projectId,
            prompt: "Run maintenance",
            schedule: { type: "manual" },
            check: { command: "true" },
          });
          expect(fullWorld.saved).toHaveLength(1);
        }).pipe(Effect.provide(fullWorld.layer));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const exit = yield* Effect.exit(
            service.scheduleTask(internalThreadScope("auto"), {
              projectId,
              prompt: "Run maintenance",
              schedule: { type: "manual" },
              check: { command: "true" },
            }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          expect(autoWorld.saved).toHaveLength(0);
        }).pipe(Effect.provide(autoWorld.layer));
      });
    },
  );

  it.effect(
    "refuses run_scheduled_task_now on a routine with check: from an outside client, but allows non-check routines and internal full-access threads",
    () => {
      const runWith = (scope: McpInvocationContext.McpInvocationScope, taskId: string) => {
        const ran: string[] = [];
        const services = Layer.mergeAll(
          NodeCrypto.layer,
          Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed({
                ...liveThreadShell(id),
                projectId,
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeed(Option.some(project)),
          }),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () =>
              Effect.succeed({
                tasks: [
                  {
                    id: ScheduledTaskId.make("with-check"),
                    projectId,
                    threadId: null,
                    check: { command: "true" },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                  },
                  {
                    id: ScheduledTaskId.make("no-check"),
                    projectId,
                    threadId: null,
                    check: null,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                  },
                ],
              } as never),
            runNow: (input) =>
              Effect.sync(() => {
                ran.push(input.id);
                return {
                  task: {
                    id: input.id,
                    threadId: null,
                    lastRunStatus: "running",
                    runCount: 1,
                    nextRunAt: null,
                  },
                } as never;
              }),
          }),
        );
        return Effect.gen(function* () {
          const toolkit = yield* ThreadToolkit.pipe(
            Effect.provide(McpToolAccess.HandlersLayer.layer(threadHandlers)),
          );
          const output = yield* toolkit
            .handle("run_scheduled_task_now" as never, { taskId } as never)
            .pipe(Stream.unwrap, Stream.runCollect);
          const lastPart = Array.from(output).at(-1) as
            | { readonly result?: { code?: string; message?: string } }
            | undefined;
          return {
            result: lastPart?.result ?? {},
            ran,
          };
        }).pipe(Effect.provide(services));
      };

      return Effect.gen(function* () {
        // Outside client + routine with check -> refused.
        const refused = yield* runWith(outsideClientScope, "with-check");
        expect(refused.result.code).toBe("capability_denied");
        expect(refused.ran).toHaveLength(0);

        // Outside client + routine without check -> allowed.
        const allowedNoCheck = yield* runWith(outsideClientScope, "no-check");
        expect(allowedNoCheck.result.code).toBeUndefined();
        expect(allowedNoCheck.ran).toEqual(["no-check"]);

        // Trusted internal full-access thread + routine with check -> allowed.
        const allowedInternal = yield* runWith(internalThreadScope("full-access"), "with-check");
        expect(allowedInternal.result.code).toBeUndefined();
        expect(allowedInternal.ran).toEqual(["with-check"]);
      });
    },
  );
});
