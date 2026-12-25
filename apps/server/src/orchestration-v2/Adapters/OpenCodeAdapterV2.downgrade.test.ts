import { assert, describe, it } from "@effect/vitest";
import type { PermissionRuleset } from "@opencode-ai/sdk/v2";
import {
  CheckpointId,
  MessageId,
  NodeId,
  OpenCodeSettings,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as ServerConfig from "../../config.ts";
import type { OpenCodeRuntimeShape } from "../../provider/opencodeRuntime.ts";
import * as IdAllocator from "../IdAllocator.ts";
import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import {
  makeOpenCodeAdapterV2,
  OPENCODE_PROVIDER,
  openCodeChildPermissionRules,
  openCodePermissionRules,
} from "./OpenCodeAdapterV2.ts";
import { openCodeRuleAction, openCodeRulesWider } from "./OpenCodePermissionEval.ts";
import { openCodeConfigPermission } from "./OpenCodeTaskRules.ts";

type Rules = ReturnType<typeof openCodePermissionRules>;
type Mode = ProviderAdapterV2RuntimePolicy["runtimeMode"];

const policy = (runtimeMode: Mode, override: Partial<ProviderAdapterV2RuntimePolicy> = {}) =>
  ProviderAdapterV2RuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: "/workspace",
    ...override,
  });

/** OpenCode applies the last rule that matches. */
const action = (rules: Rules, permission: string) =>
  rules.findLast((rule) => rule.permission === "*" || rule.permission === permission)?.action;

describe("OpenCode Task child after a thread is lowered", () => {
  it("does not keep the external_directory allow its parent once had", () => {
    // A child session copies its parent's external_directory and deny rules;
    // a parent created in a wider mode carries the allow.
    const inherited = [
      { permission: "external_directory", pattern: "*", action: "allow" } as const,
    ];
    const child = openCodeChildPermissionRules(policy("approval-required"), inherited);
    assert.equal(action(child, "external_directory"), "ask");
    assert.equal(action(child, "bash"), "ask");
  });

  it("keeps its own external_directory deny under Full access", () => {
    const deny = { permission: "external_directory", pattern: "*", action: "deny" } as const;
    const child = openCodeChildPermissionRules(policy("full-access"), [deny]);
    assert.equal(action(child, "external_directory"), "deny");
  });

  // A task_id resume keeps the child's stored rules, and session.update
  // appends: what the adapter wrote in a wider mode must not end up after the
  // parent's current rules (2026 round 7, finding 1).
  for (const [name, parent] of [
    [
      "read-only",
      policy("full-access", { approvalPolicy: "never", sandboxPolicy: { type: "readOnly" } }),
    ],
    [
      "advisor",
      policy("full-access", {
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      }),
    ],
    [
      "workspace-write",
      policy("approval-required", {
        approvalPolicy: "never",
        sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
      }),
    ],
    ["Supervised", policy("approval-required")],
  ] as const) {
    it(`leaves a narrowed Full access child no wider than a ${name} parent`, () => {
      const parentRules = openCodePermissionRules(parent);
      const stored = [
        { permission: "task", pattern: "*", action: "deny" } as const,
        ...openCodePermissionRules(policy("full-access")),
        { permission: "edit", pattern: "*", action: "allow" } as const,
        ...parentRules,
      ];
      const child = openCodeChildPermissionRules(parent, stored);
      assert.isFalse(openCodeRulesWider(child, parentRules));
      for (const [permission, input] of [
        ["bash", "npm test"],
        ["edit", "src/index.ts"],
        ["read", ".env"],
      ] as const)
        assert.equal(
          openCodeRuleAction(child, permission, input),
          openCodeRuleAction(parentRules, permission, input),
          `${permission} ${input}`,
        );
      assert.equal(openCodeRuleAction(child, "task", "general"), "deny");
    });
  }

  it("asks for bash in a Full access child resumed under a Supervised parent", () => {
    const stored = [
      { permission: "task", pattern: "*", action: "deny" } as const,
      ...openCodePermissionRules(policy("full-access")),
    ];
    const child = openCodeChildPermissionRules(policy("approval-required"), stored);
    assert.equal(openCodeRuleAction(child, "bash", "rm -rf /"), "ask");
  });
});

const SETTINGS = Schema.decodeSync(OpenCodeSettings)({});
const OLD_SESSION = "ses_old_root";

/** A fake OpenCode 1.x server holding one root session created with `rules`. */
const openLowering = Effect.fn("openLowering")(function* (input: {
  readonly suffix: string;
  readonly sessionRules: PermissionRuleset | undefined;
  readonly turnPolicy: ProviderAdapterV2RuntimePolicy;
  /** Task children of the old session, by id or with the rules they hold. */
  readonly children?: ReadonlyArray<
    string | { readonly id: string; readonly permission: PermissionRuleset }
  >;
  readonly abortFails?: boolean;
  /** The old session has one user message, so a rewind to thread start forks it. */
  readonly history?: boolean;
  /** session.get of the old session answers with this HTTP status. */
  readonly getFails?: 404 | 502;
  /** The server leaves `permission` out of every session it returns. */
  readonly omitPermission?: boolean;
}) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const calls = {
    create: [] as Array<unknown>,
    abort: [] as Array<string>,
    update: [] as Array<unknown>,
    fork: 0,
  };
  const sessions = new Map<string, PermissionRuleset | undefined>([
    [OLD_SESSION, input.sessionRules],
  ]);
  const nativeSession = (id: string) => ({
    id,
    time: { created: 1, updated: 1 },
    ...(sessions.get(id) === undefined || input.omitPermission === true
      ? {}
      : { permission: sessions.get(id) }),
  });
  const client = {
    // One agent on the server's config: Task children stay within the turn's rules.
    app: {
      agents: async () => ({
        data: [
          {
            name: "general",
            mode: "subagent",
            permission: openCodeConfigPermission(openCodePermissionRules(input.turnPolicy))?.rules,
            options: {},
          },
        ],
      }),
    },
    event: {
      subscribe: async (_input: unknown, options?: { readonly signal?: AbortSignal }) => ({
        stream: {
          [Symbol.asyncIterator]: () => ({
            next: () =>
              new Promise<IteratorResult<never>>((resolve) => {
                const done = () => resolve({ done: true, value: undefined });
                if (options?.signal?.aborted) return done();
                options?.signal?.addEventListener("abort", done, { once: true });
              }),
          }),
        },
      }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        if (sessionID === OLD_SESSION && input.getFails !== undefined)
          throw { status: input.getFails };
        return { data: nativeSession(sessionID) };
      },
      create: async (body: { permission?: PermissionRuleset }) => {
        calls.create.push(body);
        const id = `ses_new_${calls.create.length}`;
        sessions.set(id, body.permission);
        return { data: nativeSession(id) };
      },
      children: async ({ sessionID }: { sessionID: string }) => ({
        data:
          sessionID === OLD_SESSION
            ? (input.children ?? []).map((child) =>
                typeof child === "string"
                  ? { id: child, time: { created: 1, updated: 1 } }
                  : { ...child, time: { created: 1, updated: 1 } },
              )
            : [],
      }),
      abort: async ({ sessionID }: { sessionID: string }) => {
        calls.abort.push(sessionID);
        if (input.abortFails === true) throw new Error("abort timed out");
        return { data: true };
      },
      update: async (body: { sessionID: string; permission?: PermissionRuleset }) => {
        calls.update.push(body);
        if (body.permission !== undefined) sessions.set(body.sessionID, body.permission);
        return { data: nativeSession(body.sessionID) };
      },
      messages: async ({ sessionID }: { sessionID: string }) => ({
        data:
          sessionID === OLD_SESSION && input.history === true
            ? [
                {
                  info: { id: "msg_user_1", sessionID, role: "user", time: { created: 1 } },
                  parts: [],
                },
              ]
            : [],
      }),
      fork: async () => {
        calls.fork += 1;
        return { data: { id: `ses_fork_${calls.fork}`, time: { created: 1, updated: 1 } } };
      },
      summarize: async () => ({ data: true }),
    },
  };
  const instanceId = ProviderInstanceId.make(`opencode-${input.suffix}`);
  const threadId = ThreadId.make(`thread-opencode-${input.suffix}`);
  const modelSelection = { instanceId, model: "anthropic/claude-sonnet", options: [] };
  const adapter = makeOpenCodeAdapterV2({
    instanceId,
    settings: SETTINGS,
    environment: {},
    runtime: {
      // A server the adapter starts whose task tool resets a resumed child's
      // rules (1.14.19 to 1.16.x), so its config carries the mode's rules.
      connectToOpenCodeServer: () =>
        Effect.succeed({
          url: "http://test.invalid",
          external: false,
          exitCode: null,
          version: "1.15.13",
        }),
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
    runtimePolicy: input.turnPolicy,
  });
  const now = yield* DateTime.now;
  // The thread's stored row: the app keeps only the native session id.
  const row: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make(`provider-thread:opencode:${input.suffix}`),
    driver: OPENCODE_PROVIDER,
    providerInstanceId: instanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: OLD_SESSION, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  /** The resume the turn start makes, with the turn's runtime policy. */
  const resume = () =>
    runtime.resumeThread({
      providerThread: row,
      threadId,
      modelSelection,
      runtimePolicy: input.turnPolicy,
    });
  /** The fallback after a failed or skipped resume: the same row, without its native ref. */
  const replace = () =>
    runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy: input.turnPolicy,
      existingProviderThread: { ...row, nativeThreadRef: null },
      replacedNativeThreadRef: row.nativeThreadRef,
    });
  /** A `/compact` turn: it ends without native events. Returns its system notices. */
  const noticesOfTurn = (providerThread: OrchestrationV2ProviderThread, ordinal: number) =>
    Effect.gen(function* () {
      yield* runtime.startTurn({
        appThread: {
          id: threadId,
          projectId: ProjectId.make(`project-opencode-${input.suffix}`),
          title: input.suffix,
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: input.turnPolicy.runtimeMode,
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
          text: "/compact",
          attachments: [],
        },
        modelSelection,
        runtimePolicy: input.turnPolicy,
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      return events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
          ? [event.turnItem.message]
          : [],
      );
    });
  return { calls, noticesOfTurn, replace, resume, row, runtime, threadId };
});

const rulesOf = (mode: Mode, override: Partial<ProviderAdapterV2RuntimePolicy> = {}) =>
  openCodePermissionRules(policy(mode, override));

describe("OpenCode 1.x session after its thread's mode changes", () => {
  it.effect("refuses to resume a Full access session for a lower mode and starts a new one", () =>
    Effect.gen(function* () {
      for (const mode of ["approval-required", "auto-accept-edits", "auto"] as const) {
        const harness = yield* openLowering({
          suffix: `full-to-${mode}`,
          sessionRules: rulesOf("full-access"),
          turnPolicy: policy(mode),
        });
        const resumed = yield* Effect.exit(harness.resume());
        assert.isTrue(Exit.isFailure(resumed), `${mode} resumed the Full access session`);
        assert.deepEqual(harness.calls.create, []);

        const replacement = yield* harness.replace();
        assert.equal(replacement.id, harness.row.id);
        assert.equal(replacement.nativeThreadRef?.nativeId, "ses_new_1");
        assert.deepEqual(harness.calls.create, [{ permission: rulesOf(mode) }]);
      }
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect(
    "refuses an Auto-accept edits session for Supervised and Auto, keeps it for Full access",
    () =>
      Effect.gen(function* () {
        // OpenCode 1.x has no reviewer for Auto: its rules ask before every edit.
        for (const mode of ["approval-required", "auto"] as const) {
          const lowered = yield* openLowering({
            suffix: `edits-to-${mode}`,
            sessionRules: rulesOf("auto-accept-edits"),
            turnPolicy: policy(mode),
          });
          const resumed = yield* Effect.exit(lowered.resume());
          assert.isTrue(Exit.isFailure(resumed), `${mode} resumed the Auto-accept edits session`);
        }

        const raised = yield* openLowering({
          suffix: "edits-to-full-access",
          sessionRules: rulesOf("auto-accept-edits"),
          turnPolicy: policy("full-access"),
        });
        const resumed = yield* raised.resume();
        assert.equal(resumed.nativeThreadRef?.nativeId, OLD_SESSION);
        assert.deepEqual(raised.calls.create, []);
      }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("keeps the session on a raise, on the same mode and between Auto and Supervised", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [Mode, Mode]> = [
        ["approval-required", "full-access"],
        ["full-access", "full-access"],
        ["auto-accept-edits", "auto-accept-edits"],
        ["auto", "approval-required"],
        ["approval-required", "auto"],
      ];
      for (const [held, next] of cases) {
        const harness = yield* openLowering({
          suffix: `${held}-to-${next}`,
          sessionRules: rulesOf(held),
          turnPolicy: policy(next),
        });
        const resumed = yield* harness.resume();
        assert.equal(resumed.nativeThreadRef?.nativeId, OLD_SESSION, `${held} to ${next}`);
        assert.deepEqual(harness.calls.create, []);
        assert.deepEqual(harness.calls.abort, []);
      }
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("keeps a session whose rules match a turn that allows edits without asking", () =>
    Effect.gen(function* () {
      // Supervised by name, but `never` with a writable workspace allows
      // edits: the replacement would hold the same rules, so it must not loop.
      const override = {
        approvalPolicy: "never",
        sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
      };
      const harness = yield* openLowering({
        suffix: "workspace-write",
        sessionRules: rulesOf("approval-required", override),
        turnPolicy: policy("approval-required", override),
      });
      const resumed = yield* harness.resume();
      assert.equal(resumed.nativeThreadRef?.nativeId, OLD_SESSION);
      assert.deepEqual(harness.calls.create, []);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("leaves snapshot, rewind and fork reads of a Full access session alone", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "reads",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
      });
      // Callers that only read pass no runtime policy.
      const resumed = yield* harness.runtime.resumeThread({ providerThread: harness.row });
      assert.equal(resumed.nativeThreadRef?.nativeId, OLD_SESSION);
      const snapshot = yield* harness.runtime.readThreadSnapshot({ providerThread: harness.row });
      assert.equal(snapshot.providerThread.nativeThreadRef?.nativeId, OLD_SESSION);
      const rewound = yield* harness.runtime.rollbackThread({
        providerThread: harness.row,
        target: { type: "thread_start", checkpointId: CheckpointId.make("cp-0"), appRunOrdinal: 0 },
        providerThreadTurns: [],
      });
      assert.equal(rewound.providerThread.nativeThreadRef?.nativeId, OLD_SESSION);
      const fork = yield* harness.runtime.forkThread({
        sourceProviderThread: harness.row,
        targetThreadId: ThreadId.make("thread-opencode-reads-fork"),
      });
      assert.equal(fork.nativeThreadRef?.nativeId, "ses_fork_1");
      assert.deepEqual(harness.calls.create, []);
      assert.deepEqual(harness.calls.abort, []);
      assert.deepEqual(
        harness.calls.update.map((call) => (call as { sessionID: string }).sessionID),
        ["ses_fork_1"],
      );
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("creates a new session when ensureThread gets a lowered session's row", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "ensure-existing",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
      });
      const thread = yield* harness.runtime.ensureThread({
        threadId: harness.threadId,
        modelSelection: { instanceId: harness.row.providerInstanceId, model: "a/b", options: [] },
        runtimePolicy: policy("approval-required"),
        existingProviderThread: harness.row,
      });
      assert.equal(thread.id, harness.row.id);
      assert.equal(thread.nativeThreadRef?.nativeId, "ses_new_1");
      assert.deepEqual(harness.calls.create, [{ permission: rulesOf("approval-required") }]);
      // No summary handoff reaches this session, so the note must not claim one.
      const [notice] = yield* harness.noticesOfTurn(thread, 1);
      assert.include(notice, "It starts without this thread's history");
      assert.notInclude(notice ?? "", "summary");
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("shows one notice on the first turn after a lowered replacement", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "notice",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
      });
      yield* Effect.exit(harness.resume());
      const replacement = yield* harness.replace();
      const first = yield* harness.noticesOfTurn(replacement, 1);
      assert.deepEqual(first, [
        "Permissions were lowered from Full access to Supervised, so OpenCode started a new session. It got a summary of this thread, not its full history, and the old session and its background tasks were stopped.",
      ]);
      assert.deepEqual(yield* harness.noticesOfTurn(replacement, 2), []);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("shows no notice after a raise", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "raise-notice",
        sessionRules: rulesOf("approval-required"),
        turnPolicy: policy("full-access"),
      });
      const resumed = yield* harness.resume();
      assert.deepEqual(yield* harness.noticesOfTurn(resumed, 1), []);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("stops the old session's background tasks before it is replaced", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "children",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
        children: ["ses_task_child"],
      });
      assert.isTrue(Exit.isFailure(yield* Effect.exit(harness.resume())));
      // The old root too: it may still run under its wider rules.
      assert.deepEqual(harness.calls.abort, [OLD_SESSION, "ses_task_child"]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("writes the target thread's rules on a native fork", () =>
    Effect.gen(function* () {
      // A fork is marked loaded, so no resume checks it before its first turn.
      const harness = yield* openLowering({
        suffix: "fork-rules",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
      });
      const fork = yield* harness.runtime.forkThread({
        sourceProviderThread: harness.row,
        targetThreadId: ThreadId.make("thread-opencode-fork-rules"),
        runtimePolicy: policy("approval-required"),
      });
      assert.deepEqual(harness.calls.update, [
        { sessionID: fork.nativeThreadRef?.nativeId, permission: rulesOf("approval-required") },
      ]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("stops the old session's tasks and notes it when the turn start skips the resume", () =>
    Effect.gen(function* () {
      // A full session, an uncertain handoff or an idle coordinator go
      // straight to a fresh session without resumeThread.
      const harness = yield* openLowering({
        suffix: "skipped-resume",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
        children: ["ses_task_child"],
      });
      const replacement = yield* harness.replace();
      assert.equal(replacement.nativeThreadRef?.nativeId, "ses_new_1");
      assert.deepEqual(harness.calls.abort, [OLD_SESSION, "ses_task_child"]);
      assert.equal((yield* harness.noticesOfTurn(replacement, 1)).length, 1);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("stops the old session's tasks once when a refused resume falls back", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "refused-then-replaced",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
        children: ["ses_task_child"],
      });
      yield* Effect.exit(harness.resume());
      yield* harness.replace();
      assert.deepEqual(harness.calls.abort, [OLD_SESSION, "ses_task_child"]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("leaves the old session's tasks alone when a skipped resume was not a lowering", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "skipped-same-mode",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("full-access"),
        children: ["ses_task_child"],
      });
      const replacement = yield* harness.replace();
      assert.deepEqual(harness.calls.abort, []);
      assert.deepEqual(yield* harness.noticesOfTurn(replacement, 1), []);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("says the old session's tasks may still run when stopping them failed", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "abort-fails",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
        children: ["ses_task_child"],
        abortFails: true,
      });
      yield* Effect.exit(harness.resume());
      const replacement = yield* harness.replace();
      const [notice] = yield* harness.noticesOfTurn(replacement, 1);
      assert.include(notice, "could not be stopped and may still be running");
      assert.notInclude(notice ?? "", "were stopped");
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect(
    "stops a lowered session when a rewind forks it, and gives the fork the turn's rules",
    () =>
      Effect.gen(function* () {
        const harness = yield* openLowering({
          suffix: "rewind-lowered",
          sessionRules: rulesOf("full-access"),
          turnPolicy: policy("approval-required"),
          children: ["ses_task_child"],
          history: true,
        });
        const rewound = yield* harness.runtime.rollbackThread({
          providerThread: harness.row,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("cp-0"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [],
        });
        const forkId = rewound.providerThread.nativeThreadRef?.nativeId;
        assert.equal(forkId, "ses_fork_1");
        assert.deepEqual(harness.calls.abort, [OLD_SESSION, "ses_task_child"]);
        // The old sessions get the turn's rules too: the fork's history holds
        // the child's task_id, which OpenCode's task tool can resume.
        assert.deepEqual(harness.calls.update, [
          { sessionID: OLD_SESSION, permission: rulesOf("approval-required") },
          { sessionID: "ses_task_child", permission: rulesOf("approval-required") },
          { sessionID: forkId, permission: rulesOf("approval-required") },
        ]);
        // The fork holds the turn's rules: the next turn resumes it.
        const resumed = yield* harness.runtime.resumeThread({
          providerThread: rewound.providerThread,
          threadId: harness.threadId,
          modelSelection: { instanceId: harness.row.providerInstanceId, model: "a/b", options: [] },
          runtimePolicy: policy("approval-required"),
        });
        assert.equal(resumed.nativeThreadRef?.nativeId, forkId);
        const [notice] = yield* harness.noticesOfTurn(resumed, 1);
        assert.include(notice, "Permissions were lowered from Full access to Supervised");
        assert.include(notice, "up to the rewind point");
        assert.deepEqual(harness.calls.create, []);
      }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("leaves the old session alone when a rewind is not a lowering", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "rewind-same-mode",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("full-access"),
        children: ["ses_task_child"],
        history: true,
      });
      const rewound = yield* harness.runtime.rollbackThread({
        providerThread: harness.row,
        target: { type: "thread_start", checkpointId: CheckpointId.make("cp-0"), appRunOrdinal: 0 },
        providerThreadTurns: [],
      });
      assert.equal(rewound.providerThread.nativeThreadRef?.nativeId, "ses_fork_1");
      assert.deepEqual(harness.calls.abort, []);
      assert.deepEqual(yield* harness.noticesOfTurn(rewound.providerThread, 1), []);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("stops an old session it could not read when the turn start skips the resume", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "skipped-unreadable",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
        children: ["ses_task_child"],
        getFails: 502,
      });
      const replacement = yield* harness.replace();
      assert.equal(replacement.nativeThreadRef?.nativeId, "ses_new_1");
      assert.deepEqual(harness.calls.abort, [OLD_SESSION, "ses_task_child"]);
      const [notice] = yield* harness.noticesOfTurn(replacement, 1);
      assert.include(notice, "could not read the old session's permissions");
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("stops an old session it could not read when a rewind forks it", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "rewind-unreadable",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
        history: true,
        getFails: 502,
      });
      yield* harness.runtime.rollbackThread({
        providerThread: harness.row,
        target: { type: "thread_start", checkpointId: CheckpointId.make("cp-0"), appRunOrdinal: 0 },
        providerThreadTurns: [],
      });
      assert.deepEqual(harness.calls.abort, [OLD_SESSION]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("leaves an old session OpenCode no longer has alone", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "skipped-gone",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
        getFails: 404,
      });
      const replacement = yield* harness.replace();
      assert.deepEqual(harness.calls.abort, []);
      assert.deepEqual(yield* harness.noticesOfTurn(replacement, 1), []);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("resumes its own fork on a server that omits a session's rules", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "fork-omits-rules",
        sessionRules: rulesOf("approval-required"),
        turnPolicy: policy("approval-required"),
        omitPermission: true,
      });
      const fork = yield* harness.runtime.forkThread({
        sourceProviderThread: harness.row,
        targetThreadId: ThreadId.make("thread-opencode-fork-omits-rules"),
        runtimePolicy: policy("approval-required"),
      });
      const resumed = yield* harness.runtime.resumeThread({
        providerThread: fork,
        threadId: ThreadId.make("thread-opencode-fork-omits-rules"),
        modelSelection: { instanceId: harness.row.providerInstanceId, model: "a/b", options: [] },
        runtimePolicy: policy("approval-required"),
      });
      assert.equal(resumed.nativeThreadRef?.nativeId, fork.nativeThreadRef?.nativeId);
      assert.deepEqual(harness.calls.abort, []);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );
  it.effect("stops a Full access Task child when a raised thread is lowered again", () =>
    Effect.gen(function* () {
      // A raise keeps the root's Supervised rules; a Task child started during
      // the Full access turns holds Full access rules.
      const harness = yield* openLowering({
        suffix: "raised-child",
        sessionRules: rulesOf("approval-required"),
        turnPolicy: policy("approval-required"),
        children: [{ id: "ses_full_child", permission: rulesOf("full-access") }],
      });
      const resumed = yield* harness.resume();
      assert.equal(resumed.nativeThreadRef?.nativeId, OLD_SESSION);
      assert.deepEqual(harness.calls.create, []);
      assert.deepEqual(harness.calls.abort, ["ses_full_child"]);
      assert.deepEqual(harness.calls.update, [
        { sessionID: "ses_full_child", permission: rulesOf("approval-required") },
      ]);
      assert.deepEqual(yield* harness.noticesOfTurn(resumed, 1), [
        "Background tasks that held wider permissions than Supervised were stopped and now have Supervised permissions.",
      ]);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );

  it.effect("refuses a rewind that cannot stop the lowered session it forks away from", () =>
    Effect.gen(function* () {
      const harness = yield* openLowering({
        suffix: "rewind-abort-fails",
        sessionRules: rulesOf("full-access"),
        turnPolicy: policy("approval-required"),
        history: true,
        abortFails: true,
      });
      const rewound = yield* Effect.exit(
        harness.runtime.rollbackThread({
          providerThread: harness.row,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("cp-0"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [],
        }),
      );
      // No fork: the old session stays the thread's, and its next turn
      // refuses it again and retries the stop.
      assert.isTrue(Exit.isFailure(rewound));
      assert.equal(harness.calls.fork, 0);
    }).pipe(Effect.provide(IdAllocator.layer), Effect.scoped),
  );
});
