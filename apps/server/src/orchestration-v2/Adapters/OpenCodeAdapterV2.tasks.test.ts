import { assert, describe, it } from "@effect/vitest";
import type { PermissionRuleset } from "@opencode-ai/sdk/v2";
import {
  MessageId,
  NodeId,
  OpenCodeSettings,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2RuntimeRequest,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as ServerConfig from "../../config.ts";
import type { OpenCodeRuntimeShape } from "../../provider/opencodeRuntime.ts";
import * as IdAllocator from "../IdAllocator.ts";
import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { makeOpenCodeAdapterV2, openCodePermissionRules } from "./OpenCodeAdapterV2.ts";
import { openCodeConfigPermission } from "./OpenCodeTaskRules.ts";

const SETTINGS = Schema.decodeSync(OpenCodeSettings)({});
const TASK_DENY = { permission: "task", pattern: "*", action: "deny" } as const;
const supervised = ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "approval-required",
  interactionMode: "default",
  cwd: "/workspace",
});
const SUPERVISED_RULES = openCodePermissionRules(supervised);
const CONTAINED_RULES = openCodeConfigPermission(SUPERVISED_RULES)?.rules;
const FULL_RULES = openCodePermissionRules(
  ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/workspace",
  }),
);

/** A native event stream the test pushes into. */
function eventStream() {
  const queued: Array<unknown> = [];
  const waiters: Array<(value: IteratorResult<unknown>) => void> = [];
  return {
    push(value: unknown) {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter({ done: false, value });
      else queued.push(value);
    },
    stream: {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          queued.length > 0
            ? Promise.resolve({ done: false as const, value: queued.shift() })
            : new Promise<IteratorResult<unknown>>((resolve) => waiters.push(resolve)),
      }),
    },
  };
}

type Session = {
  readonly id: string;
  readonly parentID?: string;
  readonly permission?: PermissionRuleset;
};

/** A Supervised runtime on a fake OpenCode server with one root session. */
const openRuntime = Effect.fn("openRuntime")(function* (input: {
  readonly suffix: string;
  readonly external: boolean;
  readonly sessions?: ReadonlyArray<Session>;
  /** The server leaves `permission` out of every session it returns. */
  readonly omitPermission?: boolean;
  readonly forkMessages?: ReadonlyArray<unknown>;
  /** The agents the server reports; by default one on the Supervised config. */
  readonly agents?: ReadonlyArray<unknown>;
  /** The commands the server lists. */
  readonly commands?: ReadonlyArray<{ name: string; agent?: string; subtask?: boolean }>;
  /** The version the server reports; 1.15.13 by default, null for none. */
  readonly version?: string | null;
  /** session.get on this id waits, from its second call on, until the test releases it. */
  readonly holdGet?: string;
}) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const native = eventStream();
  const sent = yield* Queue.unbounded<string>();
  const calls = {
    connect: [] as Array<{ readonly environment?: NodeJS.ProcessEnv }>,
    create: [] as Array<{ readonly permission?: PermissionRuleset }>,
    update: [] as Array<{ readonly sessionID: string; readonly permission?: PermissionRuleset }>,
    abort: [] as Array<string>,
    replies: [] as Array<string>,
    command: [] as Array<string>,
    prompt: [] as Array<unknown>,
    promptAsync: [] as Array<string>,
  };
  // session.abort fails while this is set.
  const control = { abortFails: false, releaseGet: () => {} };
  let gets = 0;
  const held = new Promise<void>((resolve) => {
    control.releaseGet = resolve;
  });
  const sessions = new Map<string, Session>((input.sessions ?? []).map((s) => [s.id, s]));
  const shown = (session: Session) => {
    if (input.omitPermission !== true) return { ...session, time: { created: 1, updated: 1 } };
    const { permission: _omitted, ...rest } = session;
    return { ...rest, time: { created: 1, updated: 1 } };
  };
  let promptId = "";
  const client = {
    event: { subscribe: async () => ({ stream: native.stream }) },
    command: { list: async () => ({ data: input.commands ?? [] }) },
    app: {
      agents: async () => ({
        data: input.agents ?? [
          { name: "general", mode: "subagent", permission: CONTAINED_RULES, options: {} },
        ],
      }),
    },
    permission: {
      reply: async (body: { requestID: string; reply: string }) => {
        calls.replies.push(body.requestID);
        return { data: true };
      },
    },
    session: {
      create: async (body: { permission?: PermissionRuleset }) => {
        calls.create.push(body);
        sessions.set("ses_root", { id: "ses_root", ...body });
        return { data: shown({ id: "ses_root" }) };
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        if (sessionID === input.holdGet && ++gets > 1) await held;
        return { data: shown(sessions.get(sessionID) ?? { id: sessionID }) };
      },
      children: async ({ sessionID }: { sessionID: string }) => ({
        data: [...sessions.values()].filter((s) => s.parentID === sessionID).map(shown),
      }),
      update: async (body: { sessionID: string; permission?: PermissionRuleset }) => {
        calls.update.push(body);
        const held = sessions.get(body.sessionID) ?? { id: body.sessionID };
        sessions.set(body.sessionID, {
          ...held,
          permission: [...(held.permission ?? []), ...(body.permission ?? [])],
        });
        return { data: shown(sessions.get(body.sessionID) ?? held) };
      },
      abort: async ({ sessionID }: { sessionID: string }) => {
        calls.abort.push(sessionID);
        if (control.abortFails) throw new Error("session.abort 502");
        return { data: true };
      },
      prompt: async (body: unknown) => {
        calls.prompt.push(body);
        return { data: true };
      },
      command: async (body: { command: string }) => {
        calls.command.push(body.command);
        Queue.offerUnsafe(sent, body.command);
        return { data: true };
      },
      promptAsync: async (body: { messageID: string }) => {
        calls.promptAsync.push(body.messageID);
        promptId = body.messageID;
        return { data: true };
      },
      fork: async () => ({ data: { id: "ses_fork", time: { created: 1, updated: 1 } } }),
      messages: async ({ sessionID }: { sessionID: string }) => ({
        data: sessionID === "ses_fork" ? (input.forkMessages ?? []) : [],
      }),
    },
  };
  const instanceId = ProviderInstanceId.make(`opencode-${input.suffix}`);
  const threadId = ThreadId.make(`thread-opencode-${input.suffix}`);
  const modelSelection = { instanceId, model: "anthropic/claude-sonnet", options: [] };
  const adapter = makeOpenCodeAdapterV2({
    instanceId,
    settings: SETTINGS,
    environment: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ share: "disabled" }) },
    runtime: {
      connectToOpenCodeServer: (connect: { readonly environment?: NodeJS.ProcessEnv }) => {
        calls.connect.push(connect);
        return Effect.succeed({
          url: "http://test.invalid",
          external: input.external,
          exitCode: null,
          ...(input.version === null ? {} : { version: input.version ?? "1.15.13" }),
        });
      },
      createOpenCodeSdkClient: () => client,
    } as unknown as OpenCodeRuntimeShape,
    idAllocator,
    serverConfig: {
      cwd: "/workspace",
      attachmentsDir: "/tmp/attachments",
    } as ServerConfig.ServerConfig["Service"],
  });
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`session-opencode-${input.suffix}`),
    modelSelection,
    runtimePolicy: supervised,
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy: supervised,
  });
  const now = yield* DateTime.now;
  // One reader of the runtime's events: the requests OpenCode's asks reach
  // the user as, in order, and each child thread the adapter creates.
  const requests = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
  const created = yield* Queue.unbounded<string>();
  const failures = yield* Queue.unbounded<string>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) =>
      event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
        ? Queue.offer(requests, event.runtimeRequest)
        : event.type === "app_thread.created"
          ? Queue.offer(created, event.appThread.id)
          : event.type === "turn.terminal" && event.failure
            ? Queue.offer(failures, event.failure.message)
            : Effect.void,
    ),
    Effect.forkScoped,
  );
  const startTurn = (text: string, ordinal = 1) =>
    runtime.startTurn({
      appThread: {
        id: threadId,
        projectId: ProjectId.make(`project-opencode-${input.suffix}`),
        title: input.suffix,
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-${input.suffix}-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt-${input.suffix}-${ordinal}`),
      rootNodeId: NodeId.make(`node-${input.suffix}-${ordinal}`),
      providerThread,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message-${input.suffix}-${ordinal}`),
        text,
        attachments: [],
      },
      modelSelection,
      runtimePolicy: supervised,
    });
  /** Starts a turn whose model calls the task tool on `child`, and waits until its thread exists. */
  const resumeTask = (child: string, turn: "start" | "running" = "start") =>
    Effect.gen(function* () {
      if (turn === "start") yield* startTurn("resume the task");
      native.push({
        type: "message.updated",
        properties: {
          sessionID: "ses_root",
          info: { id: promptId, sessionID: "ses_root", role: "user", time: { created: 1 } },
        },
      });
      native.push({
        type: "session.status",
        properties: { sessionID: "ses_root", status: { type: "busy" } },
      });
      native.push({
        type: "message.part.updated",
        properties: {
          sessionID: "ses_root",
          part: {
            id: "prt_task",
            sessionID: "ses_root",
            messageID: "msg_root_assistant",
            type: "tool",
            tool: "task",
            callID: "call_task",
            state: {
              status: "running",
              input: { description: "resume", prompt: "go on", subagent_type: "general" },
              title: "resume",
              metadata: { sessionId: child },
              time: { start: 2 },
            },
          },
        },
      });
      if (turn === "start") yield* Queue.take(created);
    });
  return {
    calls,
    control,
    created: Queue.take(created),
    failure: Queue.take(failures),
    commandSent: Queue.take(sent),
    modelSelection,
    native,
    nextRequest: Queue.take(requests),
    providerThread,
    resumeTask,
    runtime,
    startTurn,
    threadId,
  };
});

describe("OpenCode server started for a thread's mode", () => {
  it.effect("starts its server with the mode's rules as config permission", () =>
    Effect.gen(function* () {
      // Round 7, finding 1: OpenCode runs a Task child under its agent's
      // rules, which come from config, not under the rules Persi writes.
      const harness = yield* openRuntime({ suffix: "config", external: false });
      const content = JSON.parse(
        harness.calls.connect[0]?.environment?.OPENCODE_CONFIG_CONTENT ?? "{}",
      );
      assert.equal(content.share, "disabled");
      assert.equal(content.permission?.["*"], "ask");
      assert.equal(content.permission?.bash, "ask");
      assert.deepEqual(harness.calls.create, [{ permission: SUPERVISED_RULES }]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("denies Task when an agent's own config grants more than the mode", () =>
    Effect.gen(function* () {
      const harness = yield* openRuntime({
        suffix: "agent-override",
        external: false,
        agents: [
          {
            name: "general",
            mode: "subagent",
            permission: [
              ...SUPERVISED_RULES,
              { permission: "bash", pattern: "*", action: "allow" },
            ],
            options: {},
          },
        ],
      });
      assert.deepEqual(harness.calls.create, [{ permission: [...SUPERVISED_RULES, TASK_DENY] }]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("denies Task below Full access on OpenCode 1.17 or later, or an unknown version", () =>
    Effect.gen(function* () {
      // Round 9, finding A: from 1.17 on, the task tool resumes a session by
      // task_id on the rules it stored, so the server's config no longer holds.
      for (const [suffix, version] of [
        ["v117", "1.17.0"],
        ["v119", "1.19.6"],
        ["unknown", null],
      ] as const) {
        const harness = yield* openRuntime({ suffix, external: false, version });
        assert.deepEqual(harness.calls.create, [{ permission: [...SUPERVISED_RULES, TASK_DENY] }]);
      }
      // A server whose task tool resets the child keeps Task, as before.
      const reset = yield* openRuntime({ suffix: "v116", external: false, version: "1.16.2" });
      assert.deepEqual(reset.calls.create, [{ permission: SUPERVISED_RULES }]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("denies Task below Full access on a server it did not start", () =>
    Effect.gen(function* () {
      const harness = yield* openRuntime({ suffix: "external", external: true });
      assert.deepEqual(harness.calls.create, [{ permission: [...SUPERVISED_RULES, TASK_DENY] }]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );
});

describe("OpenCode Task child resumed by task_id", () => {
  it.effect("remembers the rules it wrote on its own child for a server that omits them", () =>
    Effect.gen(function* () {
      // Round 7, finding 5: otherwise every check reads the child as wider and stops it.
      const harness = yield* openRuntime({
        suffix: "own-child",
        external: false,
        omitPermission: true,
        sessions: [{ id: "ses_child", parentID: "ses_root" }],
      });
      yield* harness.resumeTask("ses_child");
      assert.deepEqual(
        harness.calls.update.map((call) => call.sessionID),
        ["ses_child"],
      );
      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        threadId: harness.threadId,
        modelSelection: harness.modelSelection,
        runtimePolicy: supervised,
      });
      assert.deepEqual(harness.calls.abort, []);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("leaves another thread's wider child alone and stops the turn that resumed it", () =>
    Effect.gen(function* () {
      // Round 7, finding 3: a fork's history names the source thread's
      // children. Here an agent's own config is wider, so the server does not
      // keep children within the turn's rules and the turn is stopped.
      const harness = yield* openRuntime({
        suffix: "foreign-child",
        external: false,
        sessions: [{ id: "ses_foreign", parentID: "ses_other_root", permission: FULL_RULES }],
        agents: [{ name: "general", mode: "subagent", permission: FULL_RULES, options: {} }],
      });
      yield* harness.resumeTask("ses_foreign");
      assert.deepEqual(harness.calls.update, []);
      assert.include(harness.calls.abort, "ses_root");
      assert.notInclude(harness.calls.abort, "ses_foreign");
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("stops the turn that resumed another thread's wider child where Task is allowed", () =>
    Effect.gen(function* () {
      // Round 9, finding A: a server need not reset the child's stored rules
      // (OpenCode 1.17 and later do not), so a wider one stops the turn.
      const harness = yield* openRuntime({
        suffix: "foreign-contained",
        external: false,
        sessions: [{ id: "ses_foreign", parentID: "ses_other_root", permission: FULL_RULES }],
      });
      yield* harness.resumeTask("ses_foreign");
      assert.deepEqual(harness.calls.update, []);
      assert.include(harness.calls.abort, "ses_root");
      assert.notInclude(harness.calls.abort, "ses_foreign");
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("lets another thread's child run that holds no more than the turn", () =>
    Effect.gen(function* () {
      const harness = yield* openRuntime({
        suffix: "foreign-narrow",
        external: false,
        sessions: [{ id: "ses_foreign", parentID: "ses_other_root", permission: SUPERVISED_RULES }],
      });
      yield* harness.resumeTask("ses_foreign");
      assert.deepEqual(harness.calls.update, []);
      assert.deepEqual(harness.calls.abort, []);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );
});

describe("OpenCode session grants and another thread's Task child", () => {
  const ask = (id: string, sessionID: string) => ({
    type: "permission.asked",
    properties: {
      id,
      sessionID,
      permission: "bash",
      patterns: ["npm test"],
      always: ["npm *"],
      metadata: {},
    },
  });

  it.effect("asks the user for a foreign child's command a grant of this thread covers", () =>
    Effect.gen(function* () {
      const harness = yield* openRuntime({
        suffix: "foreign-grant",
        external: false,
        sessions: [{ id: "ses_foreign", parentID: "ses_other_root", permission: FULL_RULES }],
      });
      yield* harness.resumeTask("ses_foreign");
      harness.native.push(ask("perm_root", "ses_root"));
      const first = yield* harness.nextRequest;
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: first.id,
        decision: "acceptForSession",
      });
      harness.native.push(ask("perm_foreign", "ses_foreign"));
      const next = yield* harness.nextRequest;
      assert.equal(next.nativeRequestRef?.nativeId, "perm_foreign");
      assert.deepEqual(harness.calls.replies, ["perm_root"]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );
});

describe("OpenCode ownership of another thread's Task tree", () => {
  const ask = (id: string, sessionID: string, command = "npm test") => ({
    type: "permission.asked",
    properties: {
      id,
      sessionID,
      permission: "bash",
      patterns: [command],
      always: [`${command.split(" ")[0]} *`],
      metadata: {},
    },
  });
  /** A root ask the user accepts for the session, so a grant covers `npm *`. */
  const grantNpm = (harness: Effect.Success<ReturnType<typeof openRuntime>>) =>
    Effect.gen(function* () {
      harness.native.push(ask("perm_root", "ses_root"));
      const first = yield* harness.nextRequest;
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: first.id,
        decision: "acceptForSession",
      });
    });

  it.effect("does not answer a foreign child's descendant with this thread's grant", () =>
    Effect.gen(function* () {
      // Round 9, finding C: the descendant routes to the foreign child's state.
      const harness = yield* openRuntime({
        suffix: "foreign-descendant",
        external: false,
        sessions: [
          { id: "ses_foreign", parentID: "ses_other_root", permission: SUPERVISED_RULES },
          { id: "ses_foreign_kid", parentID: "ses_foreign", permission: SUPERVISED_RULES },
        ],
      });
      yield* harness.resumeTask("ses_foreign");
      yield* grantNpm(harness);
      harness.native.push(ask("perm_kid", "ses_foreign_kid"));
      // A root ask no grant covers: it reaches the user after the descendant's.
      harness.native.push(ask("perm_rm", "ses_root", "rm -rf build"));
      const next = yield* harness.nextRequest;
      assert.equal(next.nativeRequestRef?.nativeId, "perm_kid");
      assert.deepEqual(harness.calls.replies, ["perm_root"]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("does not record a child as this thread's before its parent shows it is", () =>
    Effect.gen(function* () {
      // Round 9, finding C: a foreign child's ask, retried while the task
      // part's session.get is still out, must not resolve to this thread.
      const harness = yield* openRuntime({
        suffix: "foreign-early",
        external: false,
        holdGet: "ses_foreign",
        sessions: [{ id: "ses_foreign", parentID: "ses_other_root", permission: SUPERVISED_RULES }],
      });
      yield* harness.startTurn("resume the task");
      yield* grantNpm(harness);
      // Before the task part: nothing relates it to this thread yet, so it is retried.
      harness.native.push(ask("perm_foreign", "ses_foreign"));
      yield* harness.resumeTask("ses_foreign", "running");
      // The retries run while the task part's session.get is still out.
      for (let step = 0; step < 4; step += 1) yield* TestClock.adjust("1 second");
      harness.control.releaseGet();
      yield* harness.created;
      for (let step = 0; step < 8; step += 1) yield* TestClock.adjust("1 second");
      assert.deepEqual(harness.calls.replies, ["perm_root"]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );
});

describe("OpenCode Task backstop that cannot stop the tree", () => {
  it.effect("fails the turn and stops again before the next prompt", () =>
    Effect.gen(function* () {
      // Round 9, finding B: the resume was already marked loaded, so no
      // later resume check would retry the stop in a warm runtime.
      const harness = yield* openRuntime({
        suffix: "unstopped",
        external: true,
        sessions: [{ id: "ses_child", parentID: "ses_root" }],
      });
      harness.control.abortFails = true;
      yield* harness.resumeTask("ses_child");
      assert.include(yield* harness.failure, "could not be stopped");
      assert.equal(harness.calls.promptAsync.length, 1);
      // Still failing: the next turn sends nothing.
      const aborts = harness.calls.abort.length;
      yield* harness.startTurn("go on", 2);
      assert.include(yield* harness.failure, "could not be stopped");
      assert.isAbove(harness.calls.abort.length, aborts);
      assert.equal(harness.calls.promptAsync.length, 1);
      // Once the stop succeeds, the prompt goes out.
      harness.control.abortFails = false;
      yield* harness.startTurn("go on", 3);
      assert.equal(harness.calls.promptAsync.length, 2);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );
});

describe("OpenCode fork that names Task sessions", () => {
  const taskHistory = [
    {
      info: { id: "msg_1", sessionID: "ses_fork", role: "assistant", time: { created: 1 } },
      parts: [{ id: "prt_1", type: "tool", tool: "task", state: { status: "completed" } }],
    },
  ];

  it.effect("denies Task in a Supervised fork whose history names Task sessions", () =>
    Effect.gen(function* () {
      const harness = yield* openRuntime({
        suffix: "fork-tasks",
        external: false,
        forkMessages: taskHistory,
      });
      yield* harness.runtime.forkThread({
        sourceProviderThread: harness.providerThread,
        targetThreadId: ThreadId.make("thread-opencode-fork-target"),
        modelSelection: harness.modelSelection,
        runtimePolicy: supervised,
      });
      const written = harness.calls.update.find((call) => call.sessionID === "ses_fork");
      assert.deepEqual(written?.permission?.at(-1), TASK_DENY);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("refuses an imported fork whose history names Task sessions", () =>
    Effect.gen(function* () {
      const harness = yield* openRuntime({
        suffix: "import-tasks",
        external: false,
        forkMessages: taskHistory,
      });
      const exit = yield* Effect.exit(
        harness.runtime.forkThread({
          sourceProviderThread: harness.providerThread,
          targetThreadId: harness.threadId,
          modelSelection: harness.modelSelection,
          runtimePolicy: supervised,
          importedSession: true,
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );
});

describe("OpenCode commands that run as a subtask", () => {
  // Round 8, findings 1 and 3: OpenCode runs a subtask command's TaskTool
  // with bypassAgentCheck, so the turn's Task deny never applies, and the
  // child runs on its agent's rules.
  it.effect("refuses a subtask command when the turn denies Task on an external server", () =>
    Effect.gen(function* () {
      const harness = yield* openRuntime({
        suffix: "external-review",
        external: true,
        commands: [{ name: "review", subtask: true }],
      });
      yield* harness.startTurn("/review staged changes");
      assert.deepEqual(harness.calls.command, []);
      assert.deepEqual(harness.calls.prompt, []);
      assert.include(yield* harness.failure, "/review");
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("refuses a command whose agent is a wider subagent", () =>
    Effect.gen(function* () {
      const harness = yield* openRuntime({
        suffix: "helper-command",
        external: false,
        commands: [{ name: "fix", agent: "helper" }],
        agents: [
          {
            name: "helper",
            mode: "subagent",
            permission: [
              ...SUPERVISED_RULES,
              { permission: "bash", pattern: "*", action: "allow" },
            ],
            options: {},
          },
        ],
      });
      yield* harness.startTurn("/fix");
      assert.deepEqual(harness.calls.command, []);
      assert.include(yield* harness.failure, "/fix");
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("sends a subtask command where the server keeps Task children within the turn", () =>
    Effect.gen(function* () {
      const harness = yield* openRuntime({
        suffix: "contained-review",
        external: false,
        commands: [{ name: "review", subtask: true }],
      });
      yield* harness.startTurn("/review").pipe(Effect.forkScoped);
      assert.equal(yield* harness.commandSent, "review");
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("sends a command that does not run as a subtask on an external server", () =>
    Effect.gen(function* () {
      const harness = yield* openRuntime({
        suffix: "external-inline",
        external: true,
        commands: [{ name: "init", subtask: false }],
      });
      yield* harness.startTurn("/init").pipe(Effect.forkScoped);
      assert.equal(yield* harness.commandSent, "init");
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("stops the turn when a child of its own appears while it denies Task", () =>
    Effect.gen(function* () {
      // Backstop: only a path that skips OpenCode's Task check starts one.
      const harness = yield* openRuntime({
        suffix: "bypassed-child",
        external: true,
        sessions: [{ id: "ses_child", parentID: "ses_root" }],
      });
      yield* harness.resumeTask("ses_child");
      assert.include(harness.calls.abort, "ses_root");
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );
});
