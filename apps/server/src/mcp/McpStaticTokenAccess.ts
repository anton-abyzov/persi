/**
 * Project allowlist and default-off fleet enforcement for static MCP client
 * tokens (2154 AC-03).
 *
 * Applies only to static MCP tokens (`scope.thread === undefined &&
 * scope.client?.staticToken === true && scope.client.principal?.kind !== "coordinator"`).
 * OAuth-approved MCP clients, coordinator fleet grants, and in-thread agents
 * keep their existing behavior unchanged.
 *
 * @module McpStaticTokenAccess
 */
import {
  OrchestratorMcpFailure,
  type ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

type Params = Readonly<Record<string, unknown>>;

/** Tools that operate across linked machines or fleet coordination. */
export const FLEET_ONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  "studio_machine_list",
  "studio_coordinator_claim_epoch",
  "studio_coordinator_message",
  "studio_coordinator_message_read",
  "studio_thread_migrate",
  "studio_handoff_ready_list",
  "studio_thread_continue_here",
  "studio_project_add_to_machine",
  "studio_project_link_accept",
  "studio_folder_copy_receive",
  "studio_route_targets",
  "studio_project_route",
  "studio_route_reach_propose",
  "studio_file_transfer",
  "studio_file_offer",
  "studio_file_chunk",
  "studio_file_bulk",
  "studio_thread_transfers",
]);

/** Tools that create, delete, or act across projects outside a project allowlist. */
const PROJECT_SCOPED_DENIED_TOOLS: ReadonlySet<string> = new Set([
  "studio_project_create",
  "studio_project_delete",
  "studio_project_clone",
  "studio_project_request",
  "studio_environment_preferences_update",
  "studio_threads_stop_all",
  "studio_threads_continue_all",
  "studio_pending_request_read",
  "studio_pending_request_respond",
]);

const PROJECT_REQUIRED_TOOLS: ReadonlySet<string> = new Set([
  "studio_thread_launch",
  "schedule_task",
  "studio_project_read",
  "studio_project_update",
  "studio_project_memory_list",
  "studio_project_memory_read",
  "studio_project_memory_write",
  "studio_project_knowledge_search",
  "studio_project_knowledge_read",
  "studio_project_plan_read",
  "studio_project_plan_claim",
  "studio_project_plan_report",
  "studio_project_plan_release",
  "studio_project_connections_list",
  "studio_project_connection_call",
  "studio_model_preference",
  "studio_report_save",
]);

const DESIGN_LIST_TOOLS: ReadonlySet<string> = new Set(["design_list", "design_system_list"]);

const DESIGN_OWNER_TOOLS: ReadonlySet<string> = new Set([
  "design_list",
  "design_get",
  "design_create",
  "design_apply",
  "design_history",
  "design_save_version",
  "design_restore",
  "design_screenshot",
  "design_system_list",
  "design_system_get",
  "design_system_scan",
  "design_system_propose",
]);

const MAX_PROJECT_LIST_PAGES = 25;

const SCHEDULED_TASK_ID_PARAMS: Readonly<Record<string, string>> = {
  update_scheduled_task: "scheduledTaskId",
  delete_scheduled_task: "scheduledTaskId",
  run_scheduled_task_now: "taskId",
};

const THREAD_ID_KEYS = [
  "threadId",
  "thread",
  "parentThreadId",
  "fromThreadId",
  "targetThreadId",
] as const;

const CROSS_MACHINE_KEYS = [
  "machine",
  "machineProjectId",
  "targetMachine",
  "sourceMachine",
  "environmentId",
] as const;

export const STATIC_TOKEN_REFUSAL_PREFIX = "This static MCP token";

const staticTokenRefusal = (reason: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `${STATIC_TOKEN_REFUSAL_PREFIX} is not permitted to do that: ${reason}`,
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const looksLikeRemoteRef = (value: string): boolean => value.includes("://") || value.includes("/");

const checkNoCrossMachineParams = (params: Params) => {
  for (const key of CROSS_MACHINE_KEYS) {
    const value = params[key];
    if (value === undefined || value === null) continue;
    if (key === "machine" && textOf(value)?.toLowerCase() === "local") continue;
    return Effect.fail(
      staticTokenRefusal(
        `fleet access is disabled on this token (cannot pass ${key}). Reissue the token with fleet access enabled if needed.`,
      ),
    );
  }
  for (const key of THREAD_ID_KEYS) {
    const value = textOf(params[key]);
    if (value !== undefined && looksLikeRemoteRef(value)) {
      return Effect.fail(
        staticTokenRefusal(
          `fleet access is disabled on this token (cannot target remote reference in ${key}).`,
        ),
      );
    }
  }
  if (Array.isArray(params.threads)) {
    for (const entry of params.threads) {
      if (typeof entry === "string" && looksLikeRemoteRef(entry.trim())) {
        return Effect.fail(
          staticTokenRefusal(
            "fleet access is disabled on this token (cannot target remote thread references).",
          ),
        );
      }
      if (isRecord(entry)) {
        for (const key of CROSS_MACHINE_KEYS) {
          const val = entry[key];
          if (val === undefined || val === null) continue;
          if (key === "machine" && textOf(val)?.toLowerCase() === "local") continue;
          return Effect.fail(
            staticTokenRefusal(
              `fleet access is disabled on this token (cannot pass ${key} in thread specs).`,
            ),
          );
        }
      }
    }
  }
  return Effect.void;
};

const filterArrayByAllowedProjects = (
  items: ReadonlyArray<unknown>,
  allowed: ReadonlySet<ProjectId>,
  idField: "id" | "projectId",
): ReadonlyArray<unknown> =>
  items.filter((item) => {
    if (!isRecord(item)) return false;
    const value = textOf(item[idField]);
    return value !== undefined && allowed.has(value as ProjectId);
  });

const filterResultForAllowedProjects = (
  toolName: string,
  result: unknown,
  allowed: ReadonlySet<ProjectId>,
): unknown => {
  if (!isRecord(result)) return result;
  if (toolName === "studio_project_list" && Array.isArray(result.projects)) {
    const projects = filterArrayByAllowedProjects(result.projects, allowed, "id");
    const scratchProjectId =
      typeof result.scratchProjectId === "string" &&
      allowed.has(result.scratchProjectId as ProjectId)
        ? result.scratchProjectId
        : undefined;
    return {
      ...result,
      projects,
      nextCursor: null,
      ...(scratchProjectId !== undefined ? { scratchProjectId } : { scratchProjectId: undefined }),
    };
  }
  if (
    (toolName === "studio_thread_list" || toolName === "studio_thread_search") &&
    Array.isArray(result.threads)
  ) {
    return {
      ...result,
      threads: filterArrayByAllowedProjects(result.threads, allowed, "projectId"),
    };
  }
  if (toolName === "studio_thread_search" && Array.isArray(result.matches)) {
    return {
      ...result,
      matches: filterArrayByAllowedProjects(result.matches, allowed, "projectId"),
    };
  }
  if (toolName === "list_scheduled_tasks" && Array.isArray(result.tasks)) {
    return {
      ...result,
      tasks: filterArrayByAllowedProjects(result.tasks, allowed, "projectId"),
    };
  }
  if (toolName === "studio_pending_request_list" && Array.isArray(result.requests)) {
    return {
      ...result,
      requests: filterArrayByAllowedProjects(result.requests, allowed, "projectId"),
    };
  }
  if (toolName === "design_list" && Array.isArray(result.designs)) {
    return {
      ...result,
      designs: result.designs.filter((item) => {
        if (!isRecord(item) || !isRecord(item.owner)) return false;
        const pid = textOf(item.owner.projectId);
        return item.owner.kind === "project" && pid !== undefined && allowed.has(pid as ProjectId);
      }),
    };
  }
  if (toolName === "design_system_list" && Array.isArray(result.systems)) {
    return {
      ...result,
      systems: result.systems.filter((item) => {
        if (!isRecord(item) || !isRecord(item.owner)) return false;
        const pid = textOf(item.owner.projectId);
        return item.owner.kind === "project" && pid !== undefined && allowed.has(pid as ProjectId);
      }),
    };
  }
  return result;
};

type AnyHandler = (
  ...args: ReadonlyArray<unknown>
) => Effect.Effect<unknown, OrchestratorMcpFailure, never>;

export const guardStaticTokenCallers = <H>(
  handlers: H,
  services: {
    readonly threads: Option.Option<ThreadManagement.ThreadManagementService["Service"]>;
    readonly scheduledTasks: Option.Option<ScheduledTaskService.ScheduledTaskService["Service"]>;
  },
): H =>
  Object.fromEntries(
    Object.entries(handlers as unknown as Record<string, AnyHandler>).map(([name, handler]) => [
      name,
      (...args: ReadonlyArray<unknown>) =>
        Effect.gen(function* () {
          const scopeOpt = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
          if (Option.isNone(scopeOpt)) return yield* handler(...args);
          const scope = scopeOpt.value;
          const client = scope.client;
          if (
            scope.thread !== undefined ||
            client === undefined ||
            client.staticToken !== true ||
            client.principal?.kind === "coordinator"
          ) {
            return yield* handler(...args);
          }

          const [rawParams, ...rest] = args;
          let params: Record<string, unknown> = isRecord(rawParams) ? { ...rawParams } : {};

          // 1. Fleet permission (default off for static tokens).
          const allowFleet = client.allowFleet === true;
          if (!allowFleet) {
            if (FLEET_ONLY_MCP_TOOLS.has(name)) {
              return yield* staticTokenRefusal(
                `${name} requires fleet access, which is disabled by default on static MCP tokens.`,
              );
            }
            yield* checkNoCrossMachineParams(params);
            if (
              (name === "studio_thread_list" || name === "studio_thread_launch") &&
              params.machine === undefined
            ) {
              params = { ...params, machine: "local" };
            }
          }

          // 2. Project allowlist enforcement when configured on the token.
          const projectIds = client.projectIds;
          if (projectIds === undefined || projectIds.length === 0) {
            return yield* handler(isRecord(rawParams) ? params : rawParams, ...rest);
          }

          const allowed = new Set<ProjectId>(projectIds);
          const requireAllowedProject = (projectId: ProjectId | null | undefined, what: string) =>
            projectId !== undefined && projectId !== null && allowed.has(projectId)
              ? Effect.void
              : Effect.fail(
                  staticTokenRefusal(
                    projectId === undefined || projectId === null
                      ? `${what} is outside this token's allowed projects.`
                      : `${what} (${projectId}) is outside this token's allowed projects.`,
                  ),
                );

          if (PROJECT_SCOPED_DENIED_TOOLS.has(name)) {
            return yield* staticTokenRefusal(
              `${name} is not allowed on a project-scoped static MCP token.`,
            );
          }

          if (params.scratch === true || params.projectless === true) {
            return yield* staticTokenRefusal(
              "a project-scoped static MCP token cannot start scratch or projectless threads.",
            );
          }

          // Check explicit projectId / sourceProjectId / targetProjectId parameters.
          for (const key of ["projectId", "sourceProjectId", "targetProjectId"] as const) {
            const value = textOf(params[key]);
            if (value !== undefined) {
              yield* requireAllowedProject(value as ProjectId, `Project ${value}`);
            }
          }

          // Design and design-system tools address projects through `params.owner`.
          if (DESIGN_OWNER_TOOLS.has(name)) {
            const rawOwner = params.owner;
            if (rawOwner !== undefined && rawOwner !== null) {
              if (!isRecord(rawOwner) || rawOwner.kind !== "project") {
                return yield* staticTokenRefusal(
                  `${name} cannot access Playground or non-project owners on a project-scoped static MCP token.`,
                );
              }
              const ownerProjectId = textOf(rawOwner.projectId);
              yield* requireAllowedProject(
                ownerProjectId as ProjectId | undefined,
                ownerProjectId ? `Project ${ownerProjectId}` : "Design owner",
              );
            } else if (projectIds.length === 1) {
              params = { ...params, owner: { kind: "project", projectId: projectIds[0] } };
            } else if (!DESIGN_LIST_TOOLS.has(name)) {
              return yield* staticTokenRefusal(
                `${name} must specify an allowed project owner on this project-scoped token.`,
              );
            }
          }

          // Tools that create/target a project must have an explicit allowed projectId.
          if (PROJECT_REQUIRED_TOOLS.has(name) && textOf(params.projectId) === undefined) {
            if (projectIds.length === 1) {
              params = { ...params, projectId: projectIds[0] };
            } else {
              return yield* staticTokenRefusal(
                `${name} must specify an allowed projectId on this project-scoped token.`,
              );
            }
          }

          // `create_threads` specs must each target an allowed project.
          if (name === "create_threads" && Array.isArray(params.threads)) {
            const topProjectId = textOf(params.projectId);
            const normalizedSpecs: Array<unknown> = [];
            for (const spec of params.threads) {
              if (!isRecord(spec)) {
                normalizedSpecs.push(spec);
                continue;
              }
              if (spec.scratch === true || spec.projectless === true) {
                return yield* staticTokenRefusal(
                  "a project-scoped static MCP token cannot create scratch or projectless threads.",
                );
              }
              const specProject = textOf(spec.projectId) ?? topProjectId;
              if (specProject !== undefined) {
                yield* requireAllowedProject(specProject as ProjectId, `Project ${specProject}`);
                normalizedSpecs.push(spec);
              } else if (projectIds.length === 1) {
                normalizedSpecs.push({ ...spec, projectId: projectIds[0] });
              } else {
                return yield* staticTokenRefusal(
                  "create_threads must specify an allowed projectId for each thread.",
                );
              }
            }
            params = { ...params, threads: normalizedSpecs };
          }

          // Narrow list queries automatically when only one project is allowed.
          if (
            (name === "studio_thread_list" ||
              name === "studio_thread_search" ||
              name === "list_scheduled_tasks" ||
              name === "studio_pending_request_list") &&
            textOf(params.projectId) === undefined &&
            projectIds.length === 1
          ) {
            params = { ...params, projectId: projectIds[0] };
          }
          if (name === "studio_project_list") {
            const { cursor: _cursor, ...withoutCursor } = params;
            const collected: Array<unknown> = [];
            const seenProjectIds = new Set<string>();
            let cursor: string | number | undefined;
            let lastResult: Record<string, unknown> | undefined;
            const seenCursors = new Set<string | number>();
            for (let page = 0; page < MAX_PROJECT_LIST_PAGES; page += 1) {
              const pageParams = {
                ...withoutCursor,
                limit: 100,
                ...(cursor !== undefined ? { cursor } : {}),
              };
              const pageResult = yield* handler(pageParams, ...rest);
              if (!isRecord(pageResult) || !Array.isArray(pageResult.projects)) {
                return filterResultForAllowedProjects(name, pageResult, allowed);
              }
              lastResult = pageResult;
              for (const project of filterArrayByAllowedProjects(
                pageResult.projects,
                allowed,
                "id",
              )) {
                const id = isRecord(project) ? textOf(project.id) : undefined;
                if (id !== undefined && !seenProjectIds.has(id)) {
                  seenProjectIds.add(id);
                  collected.push(project);
                }
              }
              const rawNext = pageResult.nextCursor;
              const nextCursor =
                typeof rawNext === "number" && Number.isFinite(rawNext) ? rawNext : textOf(rawNext);
              if (
                nextCursor === undefined ||
                seenCursors.has(nextCursor) ||
                seenProjectIds.size >= allowed.size
              ) {
                break;
              }
              seenCursors.add(nextCursor);
              cursor = nextCursor;
            }
            const base = lastResult ?? {};
            const scratchProjectId =
              typeof base.scratchProjectId === "string" &&
              allowed.has(base.scratchProjectId as ProjectId)
                ? base.scratchProjectId
                : undefined;
            return {
              ...base,
              projects: collected,
              nextCursor: null,
              ...(scratchProjectId !== undefined
                ? { scratchProjectId }
                : { scratchProjectId: undefined }),
            };
          }

          // Resolve any referenced threads and verify their project is allowed.
          const referencedThreadIds: Array<string> = [];
          for (const key of THREAD_ID_KEYS) {
            const value = textOf(params[key]);
            if (value !== undefined) referencedThreadIds.push(value);
          }
          if (name === "studio_threads_wait" && Array.isArray(params.threads)) {
            for (const entry of params.threads) {
              const value = textOf(entry);
              if (value !== undefined) referencedThreadIds.push(value);
            }
          }
          if (referencedThreadIds.length > 0) {
            if (Option.isNone(services.threads)) {
              return yield* staticTokenRefusal(
                "Persi could not verify the target thread's project, so the call was refused.",
              );
            }
            for (const threadId of referencedThreadIds) {
              if (looksLikeRemoteRef(threadId)) {
                return yield* staticTokenRefusal(
                  `cannot verify remote thread reference ${threadId} against this token's project allowlist.`,
                );
              }
              const shell = yield* services.threads.value
                .getThreadShell(ThreadId.make(threadId))
                .pipe(
                  Effect.mapError(() =>
                    staticTokenRefusal(
                      `Persi could not read thread ${threadId} to verify its project.`,
                    ),
                  ),
                );
              const projectId =
                shell === null || shell.deletedAt !== null ? undefined : shell.projectId;
              yield* requireAllowedProject(projectId, `Thread ${threadId}`);
            }
          }

          // Resolve any referenced scheduled task and verify its project is allowed.
          const taskKey = SCHEDULED_TASK_ID_PARAMS[name];
          if (taskKey !== undefined) {
            const taskId = textOf(params[taskKey]);
            if (taskId === undefined) {
              return yield* staticTokenRefusal(`${name} must specify ${taskKey}.`);
            }
            if (Option.isNone(services.scheduledTasks)) {
              return yield* staticTokenRefusal(
                "Persi could not verify the scheduled task's project, so the call was refused.",
              );
            }
            const { tasks } = yield* services.scheduledTasks.value
              .list()
              .pipe(
                Effect.mapError(() =>
                  staticTokenRefusal(
                    "Persi could not read scheduled tasks to verify project scope.",
                  ),
                ),
              );
            const found = tasks.find((task) => task.id === ScheduledTaskId.make(taskId));
            yield* requireAllowedProject(found?.projectId, `Scheduled task ${taskId}`);
          }

          const result = yield* handler(isRecord(rawParams) ? params : rawParams, ...rest);
          return filterResultForAllowedProjects(name, result, allowed);
        }),
    ]),
  ) as unknown as H;
