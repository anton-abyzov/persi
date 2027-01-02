import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ScheduledTaskId, ThreadId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { guardStaticTokenCallers } from "./McpStaticTokenAccess.ts";

const PROJ_A = ProjectId.make("proj-a");
const PROJ_B = ProjectId.make("proj-b");
const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");
const TASK_A = ScheduledTaskId.make("task-a");
const TASK_B = ScheduledTaskId.make("task-b");

const makeServices = () => {
  const threads = {
    getThreadShell: (id: ThreadId) =>
      Effect.succeed(
        id === THREAD_A
          ? ({ id: THREAD_A, projectId: PROJ_A, deletedAt: null } as never)
          : id === THREAD_B
            ? ({ id: THREAD_B, projectId: PROJ_B, deletedAt: null } as never)
            : null,
      ),
  } as unknown as ThreadManagement.ThreadManagementService["Service"];

  const scheduledTasks = {
    list: () =>
      Effect.succeed({
        tasks: [
          { id: TASK_A, projectId: PROJ_A },
          { id: TASK_B, projectId: PROJ_B },
        ],
      } as never),
  } as unknown as ScheduledTaskService.ScheduledTaskService["Service"];

  return {
    threads: Option.some(threads),
    scheduledTasks: Option.some(scheduledTasks),
  };
};

const clientScope = (
  client: Partial<McpInvocationContext.McpClientCaller> & {
    readonly access: McpInvocationContext.McpClientCaller["access"];
  },
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-local"),
  capabilities: new Set(["orchestration", "worktree"]),
  issuedAt: 1,
  requestNamespace: `client:${client.sessionId ?? "sess-1"}`,
  thread: undefined,
  client: {
    sessionId: "sess-1",
    label: "test-client",
    ...client,
  },
});

describe("McpStaticTokenAccess (2154 T-03)", () => {
  const rawHandlers = {
    studio_machine_list: (params: unknown) => Effect.succeed({ ok: true, params }),
    studio_file_transfer: (params: unknown) => Effect.succeed({ ok: true, params }),
    studio_thread_list: (params: unknown) =>
      Effect.succeed({
        params,
        threads: [
          { id: THREAD_A, projectId: PROJ_A },
          { id: THREAD_B, projectId: PROJ_B },
        ],
      }),
    studio_project_list: (params: unknown) =>
      Effect.succeed({
        params,
        projects: [
          { id: PROJ_A, title: "A" },
          { id: PROJ_B, title: "B" },
        ],
        nextCursor: "next",
        scratchProjectId: PROJ_B,
      }),
    studio_project_create: (params: unknown) => Effect.succeed({ ok: true, params }),
    studio_thread_read: (params: unknown) => Effect.succeed({ ok: true, params }),
    studio_thread_launch: (params: unknown) => Effect.succeed({ ok: true, params }),
    list_scheduled_tasks: (params: unknown) =>
      Effect.succeed({
        params,
        tasks: [
          { id: TASK_A, projectId: PROJ_A },
          { id: TASK_B, projectId: PROJ_B },
        ],
      }),
    run_scheduled_task_now: (params: unknown) => Effect.succeed({ ok: true, params }),
  };

  it.effect(
    "refuses fleet tools and cross-machine params by default, while allowing when allowFleet is true",
    () =>
      Effect.gen(function* () {
        const guarded = guardStaticTokenCallers(rawHandlers, makeServices());

        const defaultStatic = clientScope({
          access: "auto",
          staticToken: true,
          allowFleet: false,
        });

        // Fleet-only tools refused by default.
        const machinesExit = yield* Effect.exit(
          guarded
            .studio_machine_list({})
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, defaultStatic)),
        );
        expect(machinesExit._tag).toBe("Failure");

        const transferExit = yield* Effect.exit(
          guarded
            .studio_file_transfer({ targetMachine: "m4" })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, defaultStatic)),
        );
        expect(transferExit._tag).toBe("Failure");

        // Cross-machine parameter refused on ordinary tools.
        const remoteListExit = yield* Effect.exit(
          guarded
            .studio_thread_list({ machine: "m4" })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, defaultStatic)),
        );
        expect(remoteListExit._tag).toBe("Failure");

        // Remote thread ref refused.
        const remoteRefExit = yield* Effect.exit(
          guarded
            .studio_thread_read({ threadId: "m4/thread-1" })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, defaultStatic)),
        );
        expect(remoteRefExit._tag).toBe("Failure");

        // Local thread list succeeds and forces machine: "local".
        const localList = (yield* guarded
          .studio_thread_list({})
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, defaultStatic),
          )) as { params: { machine?: string } };
        expect(localList.params.machine).toBe("local");

        // Positive control: explicit allowFleet: true allows fleet tools and cross-machine calls.
        const fleetStatic = clientScope({
          access: "auto",
          staticToken: true,
          allowFleet: true,
        });
        const fleetMachines = yield* guarded
          .studio_machine_list({})
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, fleetStatic));
        expect(fleetMachines).toEqual({ ok: true, params: {} });
      }),
  );

  it.effect(
    "enforces project allowlist across projects, threads, launches, scheduled tasks, and list filtering",
    () =>
      Effect.gen(function* () {
        const guarded = guardStaticTokenCallers(rawHandlers, makeServices());
        const scopedStatic = clientScope({
          access: "auto",
          staticToken: true,
          allowFleet: false,
          projectIds: [PROJ_A],
        });

        // Allowed project thread read succeeds; disallowed project thread read refused.
        const readA = yield* guarded
          .studio_thread_read({ threadId: THREAD_A })
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic));
        expect(readA).toEqual({ ok: true, params: { threadId: THREAD_A } });

        const readBExit = yield* Effect.exit(
          guarded
            .studio_thread_read({ threadId: THREAD_B })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic)),
        );
        expect(readBExit._tag).toBe("Failure");

        // Launch in allowed project succeeds; launch in disallowed or scratch refused.
        const launchA = yield* guarded
          .studio_thread_launch({ projectId: PROJ_A })
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic));
        expect(launchA).toEqual({ ok: true, params: { projectId: PROJ_A, machine: "local" } });

        const launchBExit = yield* Effect.exit(
          guarded
            .studio_thread_launch({ projectId: PROJ_B })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic)),
        );
        expect(launchBExit._tag).toBe("Failure");

        const launchScratchExit = yield* Effect.exit(
          guarded
            .studio_thread_launch({ scratch: true })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic)),
        );
        expect(launchScratchExit._tag).toBe("Failure");

        // Creating projects is refused on a project-scoped static token.
        const createProjExit = yield* Effect.exit(
          guarded
            .studio_project_create({ title: "New" })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic)),
        );
        expect(createProjExit._tag).toBe("Failure");

        // Scheduled task in allowed project succeeds; disallowed project task refused.
        const runTaskA = yield* guarded
          .run_scheduled_task_now({ taskId: TASK_A })
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic));
        expect(runTaskA).toEqual({ ok: true, params: { taskId: TASK_A } });

        const runTaskBExit = yield* Effect.exit(
          guarded
            .run_scheduled_task_now({ taskId: TASK_B })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic)),
        );
        expect(runTaskBExit._tag).toBe("Failure");

        // List outputs filter out disallowed projects.
        const projList = (yield* guarded
          .studio_project_list({})
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic),
          )) as { projects: Array<{ id: string }>; scratchProjectId?: string };
        expect(projList.projects.map((p) => p.id)).toEqual([PROJ_A]);
        expect(projList.scratchProjectId).toBeUndefined();

        const threadList = (yield* guarded
          .studio_thread_list({})
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic),
          )) as { threads: Array<{ id: string }> };
        expect(threadList.threads.map((t) => t.id)).toEqual([THREAD_A]);

        const taskList = (yield* guarded
          .list_scheduled_tasks({})
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic),
          )) as { tasks: Array<{ id: string }> };
        expect(taskList.tasks.map((t) => t.id)).toEqual([TASK_A]);
      }),
  );

  it.effect("leaves OAuth clients and coordinator grants unrestricted by static-token guards", () =>
    Effect.gen(function* () {
      const guarded = guardStaticTokenCallers(rawHandlers, makeServices());

      const oauthScope = clientScope({
        access: "auto",
        allowFleet: true,
      });
      expect(
        yield* guarded
          .studio_machine_list({})
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, oauthScope)),
      ).toEqual({ ok: true, params: {} });

      const coordinatorScope = clientScope({
        access: "full-access",
        principal: { kind: "coordinator", environmentId: EnvironmentId.make("env-m4") },
        staticToken: true,
        allowFleet: false,
      });
      expect(
        yield* guarded
          .studio_machine_list({})
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, coordinatorScope)),
      ).toEqual({ ok: true, params: {} });
    }),
  );

  it.effect(
    "enforces project allowlist on design tools, refuses environment preference updates, and paginates studio_project_list",
    () =>
      Effect.gen(function* () {
        let projectListCalls = 0;
        const extendedHandlers = {
          ...rawHandlers,
          studio_environment_preferences_update: (params: Record<string, unknown>) =>
            Effect.succeed({ ok: true, params }),
          studio_model_preference: (params: Record<string, unknown>) =>
            Effect.succeed({ ok: true, params }),
          design_list: (params: Record<string, unknown>) =>
            Effect.succeed({
              designs: [
                { id: "d1", owner: { kind: "project", projectId: PROJ_A } },
                { id: "d2", owner: { kind: "project", projectId: PROJ_B } },
                { id: "d3", owner: { kind: "playground" } },
              ],
              params,
            }),
          design_system_list: (params: Record<string, unknown>) =>
            Effect.succeed({
              systems: [
                { id: "s1", owner: { kind: "project", projectId: PROJ_A } },
                { id: "s2", owner: { kind: "project", projectId: PROJ_B } },
                { id: "s3", owner: { kind: "playground" } },
              ],
              params,
            }),
          design_get: (params: Record<string, unknown>) => Effect.succeed({ ok: true, params }),
          design_create: (params: Record<string, unknown>) => Effect.succeed({ ok: true, params }),
          design_system_scan: (params: Record<string, unknown>) =>
            Effect.succeed({ ok: true, params }),
          studio_project_list: (params: Record<string, unknown>) => {
            projectListCalls += 1;
            const page: {
              readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly name: string }>;
              readonly nextCursor: string | null;
            } =
              params.cursor === "page-2"
                ? { projects: [{ id: PROJ_A, name: "Page2Allowed" }], nextCursor: null }
                : { projects: [{ id: PROJ_B, name: "Page1Other" }], nextCursor: "page-2" };
            return Effect.succeed(page);
          },
        };
        const guarded = guardStaticTokenCallers(extendedHandlers, makeServices());
        const scopedStatic = clientScope({
          staticToken: true,
          access: "full-access",
          allowFleet: false,
          projectIds: [PROJ_A],
        });

        // Machine-wide environment preference mutation is refused.
        const envPrefExit = yield* Effect.exit(
          guarded
            .studio_environment_preferences_update({ backgroundActivity: true })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic)),
        );
        expect(envPrefExit._tag).toBe("Failure");

        // studio_model_preference auto-fills single allowed projectId.
        expect(
          yield* guarded
            .studio_model_preference({ action: "list" })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic)),
        ).toEqual({ ok: true, params: { action: "list", projectId: PROJ_A } });

        // Design tools refuse playground and unauthorized projects, auto-fill single allowed project.
        const playgroundExit = yield* Effect.exit(
          guarded
            .design_get({ owner: { kind: "playground" }, designId: "d3" })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic)),
        );
        expect(playgroundExit._tag).toBe("Failure");

        const foreignDesignExit = yield* Effect.exit(
          guarded
            .design_create({ owner: { kind: "project", projectId: PROJ_B }, title: "x" })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic)),
        );
        expect(foreignDesignExit._tag).toBe("Failure");

        const foreignScanExit = yield* Effect.exit(
          guarded
            .design_system_scan({ owner: { kind: "project", projectId: PROJ_B } })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic)),
        );
        expect(foreignScanExit._tag).toBe("Failure");

        expect(
          yield* guarded
            .design_get({ designId: "d1" })
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic)),
        ).toEqual({
          ok: true,
          params: { designId: "d1", owner: { kind: "project", projectId: PROJ_A } },
        });

        // design_list and design_system_list filter out unauthorized and playground entries.
        const designList = (yield* guarded
          .design_list({})
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic),
          )) as { designs: Array<{ id: string }> };
        expect(designList.designs.map((d) => d.id)).toEqual(["d1"]);

        const systemList = (yield* guarded
          .design_system_list({})
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic),
          )) as { systems: Array<{ id: string }> };
        expect(systemList.systems.map((s) => s.id)).toEqual(["s1"]);

        // studio_project_list paginates past page 1 to collect allowed project on page 2.
        const paged = yield* guarded
          .studio_project_list({})
          .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scopedStatic));
        expect(projectListCalls).toBe(2);
        expect(paged.projects.map((p) => p.id)).toEqual([PROJ_A]);
        expect(paged.nextCursor).toBeNull();
      }),
  );
});
