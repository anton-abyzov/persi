/**
 * What a thread's CLI credential may reach (1716 AC-01).
 *
 * `specweave-studio` run from a thread's shell presents the thread's CLI
 * credential, not the agent's own MCP credential. The agent's credential
 * keeps its access (coordinator delegation, reads across projects, other
 * machines); the CLI credential is held to the calling thread's own project,
 * on this machine, by default-deny: a tool reaches it only when it is listed
 * here, with every thread, project and scheduled task it names resolved to a
 * project and checked against the caller's. Modes are checked as for any
 * thread caller, by the tool's declaration, at every call.
 *
 * @module McpCliAccess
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

/** What a policy may look up. Every lookup that fails refuses the call. */
export interface CliAccessContext {
  readonly callerProjectId: ProjectId;
  /** The project of a thread on this machine, or undefined when there is none. */
  readonly projectOfThread: (
    threadId: string,
  ) => Effect.Effect<ProjectId | undefined, OrchestratorMcpFailure>;
  /** The project of a scheduled task, null for one without a project, undefined when unknown. */
  readonly projectOfScheduledTask: (
    taskId: string,
  ) => Effect.Effect<ProjectId | null | undefined, OrchestratorMcpFailure>;
}

export interface CliToolPolicy {
  /** The parameters the tool runs with, or a refusal. */
  readonly params: (
    params: Params,
    context: CliAccessContext,
  ) => Effect.Effect<Params, OrchestratorMcpFailure>;
  /** Narrows a result that would list other projects. */
  readonly result?: (result: unknown, context: CliAccessContext) => unknown;
}

export const CLI_CREDENTIAL_REFUSAL_PREFIX = "This call came from a thread's CLI credential";

export const cliRefusal = (reason: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `${CLI_CREDENTIAL_REFUSAL_PREFIX}, which reaches only its own thread's project on this machine: ${reason} Use the studio-code tools in the thread for anything wider.`,
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

/** Another machine is never reachable: this server cannot hold a remote project to the caller's. */
const refuseOtherMachine = (params: Params) => {
  for (const key of ["machine", "machineProjectId"] as const) {
    const value = params[key];
    if (value === undefined || value === null) continue;
    if (key === "machine" && textOf(value)?.toLowerCase() === "local") continue;
    return Effect.fail(cliRefusal(`it cannot name another machine (${key}).`));
  }
  return Effect.void;
};

const requireSameProject = (
  projectId: ProjectId | null | undefined,
  context: CliAccessContext,
  what: string,
) =>
  projectId === context.callerProjectId
    ? Effect.void
    : Effect.fail(
        cliRefusal(
          projectId === undefined
            ? `${what} was not found on this machine.`
            : `${what} belongs to another project.`,
        ),
      );

/** An explicit project must be the caller's; an omitted one becomes the caller's. */
const scopeProject = (params: Params, context: CliAccessContext) =>
  Effect.gen(function* () {
    const named = textOf(params.projectId);
    if (named === undefined) return { ...params, projectId: context.callerProjectId };
    yield* requireSameProject(named as ProjectId, context, `Project ${named}`);
    return params;
  });

/** A named thread must be in the caller's project; an omitted one is the caller's own. */
const scopeThread = (key: string) => (params: Params, context: CliAccessContext) =>
  Effect.gen(function* () {
    yield* refuseOtherMachine(params);
    const named = textOf(params[key]);
    if (named === undefined) return params;
    yield* requireSameProject(
      yield* context.projectOfThread(named),
      context,
      `Thread ${named}`,
    );
    return params;
  });

const scopeScheduledTask = (key: string) => (params: Params, context: CliAccessContext) =>
  Effect.gen(function* () {
    const named = textOf(params[key]);
    if (named === undefined) return yield* cliRefusal("it must name a scheduled task.");
    yield* requireSameProject(
      yield* context.projectOfScheduledTask(named),
      context,
      `Scheduled task ${named}`,
    );
    return params;
  });

/**
 * Every tool the CLI credential reaches: those the `thread`, `routine`,
 * `worktree create`, `project` and `agent-context` verbs call. Anything else,
 * `mcp call` included, is refused.
 */
export const CLI_TOOL_POLICIES: Readonly<Record<string, CliToolPolicy>> = {
  studio_project_list: {
    // One full page, so the caller's project is on it; then only that project is kept.
    params: ({ cursor: _cursor, ...params }) => Effect.succeed({ ...params, limit: 100 }),
    result: (result, context) =>
      isRecord(result) && Array.isArray(result.projects)
        ? {
            ...result,
            projects: result.projects.filter(
              (project) => isRecord(project) && project.id === context.callerProjectId,
            ),
            nextCursor: null,
            scratchProjectId:
              result.scratchProjectId === context.callerProjectId
                ? result.scratchProjectId
                : undefined,
          }
        : result,
  },
  studio_thread_list: {
    // An omitted machine can mean a coordinator's inventory across machines; this one only.
    params: (params, context) =>
      refuseOtherMachine(params).pipe(
        Effect.andThen(scopeProject(params, context)),
        Effect.map((scoped) => ({ ...scoped, machine: "local" })),
      ),
  },
  studio_thread_read: { params: scopeThread("threadId") },
  studio_thread_send: { params: scopeThread("threadId") },
  studio_thread_wait: { params: scopeThread("threadId") },
  studio_thread_interrupt: { params: scopeThread("threadId") },
  studio_worktree_list: { params: scopeThread("threadId") },
  studio_threads_wait: {
    params: (params, context) =>
      Effect.gen(function* () {
        const threads = Array.isArray(params.threads) ? params.threads : [];
        for (const ref of threads) {
          const named = textOf(ref);
          // A link or ref may name another machine; only a thread id on this one is checked.
          if (named === undefined || named.includes("://") || named.includes("/")) {
            return yield* cliRefusal(`it waits only on thread ids on this machine, not ${String(ref)}.`);
          }
          yield* requireSameProject(
            yield* context.projectOfThread(named),
            context,
            `Thread ${named}`,
          );
        }
        return params;
      }),
  },
  studio_thread_launch: {
    params: (params, context) =>
      Effect.gen(function* () {
        yield* refuseOtherMachine(params);
        if (params.scratch === true || params.projectless === true) {
          return yield* cliRefusal("it cannot start a thread outside its project.");
        }
        const named = textOf(params.projectId);
        if (named !== undefined) {
          yield* requireSameProject(named as ProjectId, context, `Project ${named}`);
        }
        return params;
      }),
  },
  schedule_task: { params: scopeProject },
  list_scheduled_tasks: { params: scopeProject },
  update_scheduled_task: { params: scopeScheduledTask("scheduledTaskId") },
  delete_scheduled_task: { params: scopeScheduledTask("scheduledTaskId") },
  run_scheduled_task_now: { params: scopeScheduledTask("taskId") },
};

const lookupFailed = (what: string) =>
  cliRefusal(`Persi could not read ${what} to check it, so the call was refused.`);

/** The lookups, from the services the handlers layer was built with; a missing one refuses. */
export const makeCliAccessContext = (input: {
  readonly callerThreadId: ThreadId;
  readonly threads: Option.Option<ThreadManagement.ThreadManagementService["Service"]>;
  readonly scheduledTasks: Option.Option<ScheduledTaskService.ScheduledTaskService["Service"]>;
}): Effect.Effect<CliAccessContext, OrchestratorMcpFailure> =>
  Effect.gen(function* () {
    if (Option.isNone(input.threads)) return yield* lookupFailed("the calling thread");
    const threads = input.threads.value;
    const projectOfThread = (threadId: string) =>
      threads.getThreadShell(ThreadId.make(threadId)).pipe(
        Effect.mapError(() => lookupFailed(`thread ${threadId}`)),
        Effect.map((shell) =>
          shell === null || shell.deletedAt !== null ? undefined : shell.projectId,
        ),
      );
    const callerProjectId = yield* projectOfThread(input.callerThreadId);
    if (callerProjectId === undefined) return yield* lookupFailed("the calling thread");
    const projectOfScheduledTask = (taskId: string) =>
      Option.isNone(input.scheduledTasks)
        ? Effect.fail(lookupFailed("scheduled tasks"))
        : input.scheduledTasks.value.list().pipe(
            Effect.mapError(() => lookupFailed("scheduled tasks")),
            Effect.map(({ tasks }) => {
              const task = tasks.find(
                (candidate) => candidate.id === ScheduledTaskId.make(taskId),
              );
              return task === undefined ? undefined : task.projectId;
            }),
          );
    return { callerProjectId, projectOfThread, projectOfScheduledTask };
  });

type AnyHandler = (
  ...args: ReadonlyArray<unknown>
) => Effect.Effect<unknown, OrchestratorMcpFailure, never>;

/**
 * Puts the CLI check in front of every handler. A call on any other
 * credential runs as before; one on a CLI credential runs only through its
 * tool's policy.
 */
export const guardCliCallers = <H>(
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
          const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
          if (Option.isNone(scope)) return yield* lookupFailed("who is calling");
          const caller = scope.value.thread;
          if (caller === undefined || caller.credential !== "cli") return yield* handler(...args);
          const policy = CLI_TOOL_POLICIES[name];
          if (policy === undefined) {
            return yield* cliRefusal(`${name} is not one of the tools it may call.`);
          }
          const context = yield* makeCliAccessContext({
            callerThreadId: caller.threadId,
            threads: services.threads,
            scheduledTasks: services.scheduledTasks,
          });
          const [params, ...rest] = args;
          const scoped = yield* policy.params(isRecord(params) ? params : {}, context);
          const result = yield* handler(scoped, ...rest);
          return policy.result === undefined ? result : policy.result(result, context);
        }),
    ]),
  ) as unknown as H;

const CLI_CREDENTIAL_VALUE =
  /(SPECWITHCODE_THREAD_MCP_AUTHORIZATION["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[A-Za-z0-9._~+/=-]+/giu;

/**
 * Text with every thread CLI credential value replaced. A Cursor or
 * OpenCode 2 thread receives its ticket as a tool result and passes it in a
 * shell command, so both reach its timeline; other threads and clients that
 * read that timeline must not get a credential that acts at its modes.
 */
export const redactCliCredentials = (text: string): string =>
  text.replace(CLI_CREDENTIAL_VALUE, "$1[redacted]");
