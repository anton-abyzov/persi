import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { CLI_CREDENTIAL_REFUSAL_PREFIX, CLI_TOOL_POLICIES } from "./McpCliAccess.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";

// 1716 AC-01: a thread's CLI credential reaches only its own project, on this
// machine, at the thread's current modes; the agent's own credential is
// unchanged. Inert fixtures: probe tools named like the real ones.

const ownProject = ProjectId.make("project:own");
const otherProject = ProjectId.make("project:other");
const caller = ThreadId.make("thread:caller");
const sibling = ThreadId.make("thread:sibling");
const foreign = ThreadId.make("thread:foreign");

const shells = new Map<ThreadId, ReturnType<typeof liveThreadShell>>();
const resetShells = () => {
  shells.clear();
  shells.set(caller, { ...liveThreadShell(caller), projectId: ownProject });
  shells.set(sibling, {
    ...liveThreadShell(sibling, { runtimeMode: "approval-required" }),
    projectId: ownProject,
  });
  shells.set(foreign, { ...liveThreadShell(foreign), projectId: otherProject });
};
const setModes = (threadId: ThreadId, runtimeMode: RuntimeMode) => {
  shells.set(threadId, { ...shells.get(threadId)!, runtimeMode });
};

const scope = (credential?: "cli"): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${caller}${credential === undefined ? "" : ":cli"}`,
  thread: {
    threadId: caller,
    providerSessionId: `provider:${caller}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(credential === undefined ? {} : { credential }),
  },
  client: undefined,
  capabilities: new Set(["orchestration", "worktree"]),
  issuedAt: 0,
});
const cli = scope("cli");
const native = scope();

const ran = Schema.Struct({ ran: Schema.String });
const probe = {
  success: ran,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};
const threadParams = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  machine: Schema.optional(Schema.String),
});
const ProbeToolkit = Toolkit.make(
  Tool.make("studio_thread_read", { ...probe, parameters: threadParams }),
  Tool.make("studio_thread_send", { ...probe, parameters: threadParams }),
  Tool.make("studio_thread_list", {
    ...probe,
    parameters: Schema.Struct({
      projectId: Schema.optional(ProjectId),
      machine: Schema.optional(Schema.String),
    }),
  }),
  Tool.make("studio_thread_launch", {
    ...probe,
    parameters: Schema.Struct({
      projectId: Schema.optional(ProjectId),
      scratch: Schema.optional(Schema.Boolean),
      machine: Schema.optional(Schema.String),
      runtimeMode: Schema.optional(RuntimeMode),
      interactionMode: Schema.optional(ProviderInteractionMode),
    }),
  }),
  Tool.make("studio_project_list", {
    ...probe,
    success: Schema.Struct({
      projects: Schema.Array(Schema.Struct({ id: Schema.String })),
      nextCursor: Schema.NullOr(Schema.Number),
    }),
  }),
  Tool.make("update_scheduled_task", {
    ...probe,
    parameters: Schema.Struct({ scheduledTaskId: Schema.String }),
  }),
  Tool.make("delegate_task", probe),
);

const handlers: McpToolAccess.Handlers<typeof ProbeToolkit.tools> = {
  studio_thread_read: McpToolAccess.reads((input) =>
    Effect.succeed({ ran: `read ${input.threadId ?? "own"}` }),
  ),
  studio_thread_send: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) => Effect.succeed({ ran: `sent ${input.threadId ?? "own"}` }),
  ),
  studio_thread_list: McpToolAccess.reads((input) =>
    Effect.succeed({
      ran: `listed ${input.projectId ?? "every project"}${input.machine === "local" ? " here" : ""}`,
    }),
  ),
  studio_thread_launch: McpToolAccess.startsThreads(
    (input) => input,
    (input, modes) =>
      Effect.succeed({ ran: `launched ${input.projectId ?? "own"} ${modes.runtimeMode}` }),
  ),
  studio_project_list: McpToolAccess.reads(() =>
    Effect.succeed({ projects: [{ id: ownProject }, { id: otherProject }], nextCursor: 2 }),
  ),
  update_scheduled_task: McpToolAccess.writes((input) =>
    Effect.succeed({ ran: `updated ${input.scheduledTaskId}` }),
  ),
  delegate_task: McpToolAccess.writes(() => Effect.succeed({ ran: "delegated" })),
};

const server = McpHttpServer.toolkitRegistration(
  ProbeToolkit,
  McpToolAccess.toLayer(ProbeToolkit, handlers),
).pipe(
  Layer.provideMerge(McpServer.McpServer.layer),
  Layer.provideMerge(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
      getThreadRecords: () => Effect.succeed({ runs: [], turnItems: [] } as never),
    }),
  ),
  Layer.provideMerge(
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({
      list: () =>
        Effect.succeed({
          tasks: [
            { id: "task:own", projectId: ownProject },
            { id: "task:other", projectId: otherProject },
            { id: "task:personal", projectId: null },
          ],
        } as never),
    }),
  ),
);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The tool's text answer: its result JSON, or the refusal's code and message. */
const call = (
  tool: string,
  invocation: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((mcp) => mcp.callTool({ name: tool, arguments: args })),
    Effect.map(({ content }) => {
      const text = content.map((part) => (part.type === "text" ? part.text : "")).join("");
      const parsed = JSON.parse(text) as Record<string, unknown>;
      return typeof parsed.code === "string"
        ? { refused: parsed.code, message: String(parsed.message) }
        : { value: parsed };
    }),
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const ranText = (outcome: { readonly value?: Record<string, unknown> }) => outcome.value?.ran;

it.effect.each([
  // [tool, args, what the CLI credential gets, what the agent's own credential gets]
  ["studio_thread_read", { threadId: sibling }, "read thread:sibling", "read thread:sibling"],
  ["studio_thread_read", {}, "read own", "read own"],
  ["studio_thread_read", { threadId: foreign }, "refused", "read thread:foreign"],
  ["studio_thread_read", { threadId: "thread:missing" }, "refused", "read thread:missing"],
  ["studio_thread_read", { threadId: sibling, machine: "m4" }, "refused", "read thread:sibling"],
  ["studio_thread_send", { threadId: sibling }, "sent thread:sibling", "sent thread:sibling"],
  ["studio_thread_send", { threadId: foreign }, "refused", "sent thread:foreign"],
  // An omitted project is the caller's, never every project.
  ["studio_thread_list", {}, "listed project:own here", "listed every project"],
  ["studio_thread_list", { projectId: ownProject }, "listed project:own here", "listed project:own"],
  ["studio_thread_list", { projectId: otherProject }, "refused", "listed project:other"],
  ["studio_thread_list", { machine: "local" }, "listed project:own here", "listed every project here"],
  ["studio_thread_launch", {}, "launched own full-access", "launched own full-access"],
  ["studio_thread_launch", { projectId: otherProject }, "refused", "launched project:other full-access"],
  ["studio_thread_launch", { scratch: true }, "refused", "launched own full-access"],
  ["studio_thread_launch", { machine: "m4" }, "refused", "launched own full-access"],
  ["update_scheduled_task", { scheduledTaskId: "task:own" }, "updated task:own", "updated task:own"],
  ["update_scheduled_task", { scheduledTaskId: "task:other" }, "refused", "updated task:other"],
  ["update_scheduled_task", { scheduledTaskId: "task:personal" }, "refused", "updated task:personal"],
  // Default-deny: a tool the CLI policy does not list.
  ["delegate_task", {}, "refused", "delegated"],
] as const)("%s %o: CLI %s, agent %s", ([tool, args, viaCli, viaNative]) =>
  Effect.gen(function* () {
    resetShells();
    const cliOutcome = yield* call(tool, cli, args);
    if (viaCli === "refused") {
      expect(cliOutcome.refused).toBe("capability_denied");
      expect(cliOutcome.message).toContain(CLI_CREDENTIAL_REFUSAL_PREFIX);
    } else {
      expect(ranText(cliOutcome)).toBe(viaCli);
    }
    expect(ranText(yield* call(tool, native, args))).toBe(viaNative);
  }).pipe(Effect.provide(server)),
);

it.effect("narrows the project list to the caller's project for the CLI only", () =>
  Effect.gen(function* () {
    resetShells();
    expect((yield* call("studio_project_list", cli)).value).toEqual({
      projects: [{ id: ownProject }],
      nextCursor: null,
    });
    expect((yield* call("studio_project_list", native)).value?.projects).toHaveLength(2);
  }).pipe(Effect.provide(server)),
);

it.effect("reads the thread's current modes at every CLI call", () =>
  Effect.gen(function* () {
    resetShells();
    expect(ranText(yield* call("studio_thread_launch", cli, { runtimeMode: "full-access" }))).toBe(
      "launched own full-access",
    );
    // The user lowers the calling thread; its next CLI call is held to the new mode.
    setModes(caller, "approval-required");
    expect((yield* call("studio_thread_launch", cli, { runtimeMode: "full-access" })).refused).toBe(
      "runtime_mode_escalation_denied",
    );
    expect(ranText(yield* call("studio_thread_launch", cli))).toBe(
      "launched own approval-required",
    );
    // A target raised above the caller is refused too.
    setModes(sibling, "full-access");
    expect((yield* call("studio_thread_send", cli, { threadId: sibling })).refused).toBe(
      "runtime_mode_escalation_denied",
    );
  }).pipe(Effect.provide(server)),
);

it.effect("refuses when the calling thread cannot be read, instead of guessing its project", () =>
  Effect.gen(function* () {
    resetShells();
    shells.delete(caller);
    const outcome = yield* call("studio_thread_list", cli);
    expect(outcome.refused).toBe("capability_denied");
  }).pipe(Effect.provide(server)),
);

it("lists only tools the CLI verbs call", () => {
  expect(Object.keys(CLI_TOOL_POLICIES).sort()).toEqual([
    "delete_scheduled_task",
    "list_scheduled_tasks",
    "run_scheduled_task_now",
    "schedule_task",
    "studio_project_list",
    "studio_thread_interrupt",
    "studio_thread_launch",
    "studio_thread_list",
    "studio_thread_read",
    "studio_thread_send",
    "studio_thread_wait",
    "studio_threads_wait",
    "studio_worktree_list",
    "update_scheduled_task",
  ]);
});
