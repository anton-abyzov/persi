/**
 * MCP access prompts (`mcpServer/elicitation/request`) in a Codex Full access
 * turn, replayed through the real adapter: who owns a prompt without a turn
 * id, what Codex gets when nobody can answer, and what goes on the wire.
 * Also what Full access keeps from "never": the prompts Codex refused or
 * answered itself under it get the same answer here, without the app.
 * The recorded `turn/start` frames carry `"never"`, as recordings made before
 * the granular Full access policy do, so they also pin that those replay.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CodexSettings,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
  ProjectId,
  type ProviderApprovalDecision,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@specweave-studio/contracts";
import * as CodexClient from "@specweave-studio/effect-codex-app-server/client";
import * as CodexReplay from "@specweave-studio/effect-codex-app-server/replay";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import packageJson from "../../../package.json" with { type: "json" };
import * as IdAllocator from "../IdAllocator.ts";
import {
  ProviderAdapterOpenSessionError,
  ProviderAdapterV2RuntimePolicy,
  type ProviderAdapterV2Event,
  type ProviderAdapterV2TurnInput,
} from "../ProviderAdapter.ts";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";
import { makeReplayServerConfig, withCodexReplayChildMetadata } from "./CodexAdapterV2.testkit.ts";

const MODEL_SELECTION = {
  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;
const RUNTIME_POLICY = ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

const replayTurn = (id: string, status: "inProgress" | "completed") => ({
  id,
  items: [],
  itemsView: "notLoaded",
  status,
  error: null,
  startedAt: 1782622440,
  completedAt: status === "completed" ? 1782622450 : null,
  durationMs: null,
});

const inbound = (frame: Record<string, unknown>): CodexReplay.CodexAppServerReplayEntry => ({
  type: "emit_inbound",
  frame,
});

function preamble(nativeThreadId: string, nativeTurnId: string, prompt: string) {
  return [
    {
      type: "expect_outbound",
      frame: {
        id: 1,
        method: "initialize",
        params: {
          clientInfo: {
            name: "SpecWeave Studio",
            title: "SpecWeave Studio",
            version: packageJson.version,
          },
          capabilities: { experimentalApi: true, optOutNotificationMethods: ["turn/diff/updated"] },
        },
      },
    },
    inbound({
      id: 1,
      result: {
        userAgent: "SpecWeave Studio/0.156.1",
        codexHome: "/tmp/codex-home",
        platformFamily: "unix",
        platformOs: "macos",
      },
    }),
    { type: "expect_outbound", frame: { method: "initialized" } },
    {
      type: "expect_outbound",
      frame: {
        id: 2,
        method: "thread/start",
        params: { config: CodexAdapterV2.CODEX_THREAD_CONFIG },
      },
    },
    inbound({
      id: 2,
      result: {
        thread: {
          id: nativeThreadId,
          sessionId: nativeThreadId,
          projectId: null,
          forkedFromId: null,
          preview: "",
          ephemeral: false,
          modelProvider: "openai",
          createdAt: 1782622440,
          updatedAt: 1782622440,
          status: { type: "idle" },
          path: `/tmp/${nativeThreadId}.jsonl`,
          cwd: "/workspace",
          cliVersion: "0.144.0",
          source: "vscode",
          threadSource: null,
          agentNickname: null,
          agentRole: null,
          gitInfo: null,
          name: null,
          turns: [],
        },
        model: "gpt-5.4",
        modelProvider: "openai",
        serviceTier: null,
        cwd: "/workspace",
        instructionSources: [],
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
        reasoningEffort: "medium",
      },
    }),
    {
      type: "expect_outbound",
      frame: {
        id: 3,
        method: "turn/start",
        params: {
          threadId: nativeThreadId,
          input: [{ type: "text", text: prompt }],
          cwd: "/workspace",
          model: "gpt-5.4",
          // Recorded before Full access sent the granular policy.
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
          summary: "detailed",
        },
      },
    },
    inbound({ id: 3, result: { turn: replayTurn(nativeTurnId, "inProgress") } }),
    inbound({
      method: "turn/started",
      params: { threadId: nativeThreadId, turn: replayTurn(nativeTurnId, "inProgress") },
    }),
  ] satisfies ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>;
}

/** One turn that receives `request`, answers it with `answer`, then completes. */
const transcript = (input: {
  readonly scenario: string;
  readonly before?: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>;
  readonly method?: string;
  readonly request: Record<string, unknown>;
  readonly answer: Record<string, unknown>;
}): CodexReplay.CodexAppServerReplayTranscript => {
  const nativeThreadId = `${input.scenario}-thread`;
  const nativeTurnId = `${input.scenario}-turn`;
  return {
    provider: "codex",
    protocol: "codex.app-server",
    version: "0.144.0",
    scenario: input.scenario,
    entries: [
      ...preamble(nativeThreadId, nativeTurnId, input.scenario),
      ...(input.before ?? []),
      inbound({
        id: 0,
        method: input.method ?? "mcpServer/elicitation/request",
        params: input.request,
      }),
      { type: "expect_outbound", frame: { id: 0, result: input.answer } },
      inbound({
        method: "turn/completed",
        params: { threadId: nativeThreadId, turn: replayTurn(nativeTurnId, "completed") },
      }),
    ],
  };
};

/** Runs the transcript's turn; a pending approval gets `decision`, and without one fails the run. */
const runTurn = (
  replay: CodexReplay.CodexAppServerReplayTranscript,
  decision?: ProviderApprovalDecision,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const serverConfig = yield* makeReplayServerConfig(replay.scenario).pipe(Effect.orDie);
    const driver = yield* CodexReplay.makeReplayDriver(replay);
    // A frame that does not match the transcript fails here, with what was sent.
    const replayFailure: Effect.Effect<never> = Effect.gen(function* () {
      const failure = (yield* Ref.get(driver.state)).failure;
      if (failure !== null) return yield* Effect.die(failure.message);
      yield* Effect.yieldNow;
      return yield* replayFailure;
    });
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(serverConfig.baseDir, { recursive: true }).pipe(Effect.ignore),
    );
    const adapter = CodexAdapterV2.makeCodexAdapterV2({
      instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
      settings: yield* Schema.decodeEffect(CodexSettings)({}),
      environment: {},
      clientFactory: {
        open: (openInput) =>
          Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapterOpenSessionError({
                  driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                  providerSessionId: openInput.providerSessionId,
                  cause,
                }),
            ),
            Effect.flatMap((context) =>
              Effect.service(CodexClient.CodexAppServerClient).pipe(
                Effect.map((client) => withCodexReplayChildMetadata(client, replay)),
                Effect.provide(context),
              ),
            ),
          ),
      },
      crypto: yield* Crypto.Crypto,
      fileSystem,
      idAllocator,
      serverConfig,
      continuationRequests: { offer: () => Effect.void },
    });
    const threadId = ThreadId.make(`thread-${replay.scenario}`);
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-${replay.scenario}`),
      modelSelection: MODEL_SELECTION,
      runtimePolicy: RUNTIME_POLICY,
    });
    const providerThread: OrchestrationV2ProviderThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: MODEL_SELECTION,
      runtimePolicy: RUNTIME_POLICY,
    });
    const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
    const terminal = yield* Deferred.make<void>();
    const statuses: Array<string> = [];
    yield* runtime.events.pipe(
      Stream.runForEach((event: ProviderAdapterV2Event) =>
        event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
          ? Queue.offer(pending, event.runtimeRequest)
          : event.type === "turn.terminal"
            ? Effect.sync(() => statuses.push(event.status)).pipe(
                Effect.andThen(Deferred.succeed(terminal, undefined)),
              )
            : Effect.void,
      ),
      Effect.forkScoped,
    );
    const now = yield* DateTime.now;
    const attemptId = RunAttemptId.make(`${replay.scenario}-attempt`);
    const turnInput: ProviderAdapterV2TurnInput = {
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make(`project-${threadId}`),
        title: "Codex access prompt test",
        providerInstanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        modelSelection: MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-${attemptId}`),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId,
      rootNodeId: NodeId.make(`node-${attemptId}`),
      providerThread,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message-${attemptId}`),
        text: replay.scenario,
        attachments: [],
      },
      modelSelection: MODEL_SELECTION,
      runtimePolicy: RUNTIME_POLICY,
    };
    yield* runtime.startTurn(turnInput);
    let request: OrchestrationV2RuntimeRequest | undefined;
    if (decision !== undefined) {
      request = yield* Effect.raceFirst(Queue.take(pending), replayFailure);
      yield* runtime.respondToRuntimeRequest({ requestId: request.id, decision });
    }
    const unexpectedPrompt = Queue.take(pending).pipe(
      Effect.flatMap((asked) => Effect.die(`The app was asked: ${asked.kind} prompt`)),
    );
    yield* Effect.raceAllFirst([Deferred.await(terminal), replayFailure, unexpectedPrompt]);
    return { request, statuses };
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(IdAllocator.layer, NodeServices.layer)));

const accessForm = {
  type: "object",
  properties: { approval: { type: "string", enum: ["once", "always"] } },
  required: ["approval"],
};

describe("Codex access prompts in a Full access turn", () => {
  it.effect.each(["present", "null"] as const)(
    "shows a yes-or-no access prompt with a %s turn id to the app",
    (turnIdKind) =>
      Effect.gen(function* () {
        const scenario = `access-turn-id-${turnIdKind}`;
        const result = yield* runTurn(
          transcript({
            scenario,
            request: {
              threadId: `${scenario}-thread`,
              // Some prompts arrive with no turn id: the thread's active turn owns them.
              turnId: turnIdKind === "null" ? null : `${scenario}-turn`,
              serverName: "browser",
              mode: "form",
              message: "Allow access to example.com?",
              requestedSchema: accessForm,
            },
            answer: { action: "accept", content: { approval: "once" } },
          }),
          "accept",
        );
        assert.equal(result.request?.kind, "mcp-elicitation");
        assert.deepEqual(result.statuses, ["completed"]);
      }),
  );

  it.effect("sends a subagent thread's prompt without a turn id to its parent's turn", () =>
    Effect.gen(function* () {
      const scenario = "access-subagent-parent";
      const childThreadId = `${scenario}-child-thread`;
      const result = yield* runTurn(
        transcript({
          scenario,
          before: [
            inbound({
              method: "item/completed",
              params: {
                item: {
                  type: "subAgentActivity",
                  id: `${scenario}-subagent-call`,
                  kind: "started",
                  agentThreadId: childThreadId,
                  agentPath: "/root/browse",
                },
                threadId: `${scenario}-thread`,
                turnId: `${scenario}-turn`,
                completedAtMs: 1782622441000,
              },
            }),
          ],
          request: {
            // The child thread has no turn of its own yet.
            threadId: childThreadId,
            turnId: null,
            serverName: "browser",
            mode: "form",
            message: "Allow access to example.com?",
            requestedSchema: accessForm,
          },
          answer: { action: "accept", content: { approval: "once" } },
        }),
        "accept",
      );
      assert.equal(result.request?.kind, "mcp-elicitation");
      assert.deepEqual(result.statuses, ["completed"]);
    }),
  );

  it.effect("answers cancel, not decline, when no turn can own the prompt", () =>
    Effect.gen(function* () {
      const result = yield* runTurn(
        transcript({
          scenario: "access-no-turn",
          request: {
            threadId: "a-thread-with-no-turn",
            turnId: null,
            serverName: "browser",
            mode: "form",
            message: "Allow access to example.com?",
            requestedSchema: accessForm,
          },
          answer: { action: "cancel" },
        }),
      );
      assert.deepEqual(result.statuses, ["completed"]);
    }),
  );

  it.effect("runs Persi's own tool even when the prompt has no turn to belong to", () =>
    Effect.gen(function* () {
      const result = yield* runTurn(
        transcript({
          scenario: "access-studio-tool-no-turn",
          request: {
            threadId: "a-thread-with-no-turn",
            turnId: null,
            serverName: "studio-code",
            mode: "form",
            message: 'Allow the studio-code MCP server to run tool "delegate_task"?',
            _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"] },
            requestedSchema: { type: "object", properties: {} },
          },
          answer: { action: "accept", content: {} },
        }),
      );
      assert.deepEqual(result.statuses, ["completed"]);
    }),
  );

  it.effect("sends cancel to Codex for a how-long choice the prompt did not offer", () =>
    Effect.gen(function* () {
      // The adapter passes this answer to Codex as it is: the choice could not
      // be applied, which is not the person's refusal.
      const scenario = "access-unoffered-choice";
      const result = yield* runTurn(
        transcript({
          scenario,
          request: {
            threadId: `${scenario}-thread`,
            turnId: `${scenario}-turn`,
            serverName: "browser",
            mode: "form",
            message: "Allow access to example.com?",
            requestedSchema: {
              type: "object",
              properties: { approval: { type: "string", enum: ["once"] } },
              required: ["approval"],
            },
          },
          answer: { action: "cancel" },
        }),
        "acceptForSession",
      );
      assert.equal(result.request?.kind, "mcp-elicitation");
      assert.deepEqual(result.statuses, ["completed"]);
    }),
  );
});

describe('Codex Full access keeps what "never" did', () => {
  const nativeIds = (scenario: string) => ({
    threadId: `${scenario}-thread`,
    turnId: `${scenario}-turn`,
  });
  const refused = [
    {
      // Under "never" Codex forbids a command it flags as dangerous; under the
      // granular policy it asks instead, and Full access would accept it.
      scenario: "refuse-dangerous-command",
      method: "item/commandExecution/requestApproval",
      request: (scenario: string) => ({
        ...nativeIds(scenario),
        itemId: "native-command",
        startedAtMs: 1782622441000,
        command: "rm -rf /workspace/build",
        cwd: "/workspace",
        reason: "Clean the build folder",
      }),
      answer: { decision: "decline" },
    },
    {
      scenario: "refuse-file-change",
      method: "item/fileChange/requestApproval",
      // The file change is under way, so the app would show it.
      before: (scenario: string) => [
        inbound({
          method: "item/started",
          params: {
            ...nativeIds(scenario),
            startedAtMs: 1782622441000,
            item: {
              type: "fileChange",
              id: "native-file-change",
              status: "inProgress",
              changes: [
                { path: "/etc/hosts", kind: { type: "add" }, diff: "+127.0.0.1 example.com\n" },
              ],
            },
          },
        }),
      ],
      request: (scenario: string) => ({
        ...nativeIds(scenario),
        itemId: "native-file-change",
        startedAtMs: 1782622441000,
        reason: "Write outside the workspace",
        grantRoot: "/etc",
      }),
      answer: { decision: "decline" },
    },
    {
      scenario: "refuse-permissions",
      method: "item/permissions/requestApproval",
      request: (scenario: string) => ({
        ...nativeIds(scenario),
        itemId: "native-permissions",
        startedAtMs: 1782622441000,
        cwd: "/workspace",
        permissions: { fileSystem: { write: ["/etc/hosts"] }, network: { enabled: true } },
        reason: "Edit the hosts file",
      }),
      answer: { permissions: {}, scope: "turn" },
    },
    {
      scenario: "refuse-legacy-exec",
      method: "execCommandApproval",
      request: (scenario: string) => ({
        conversationId: `${scenario}-thread`,
        callId: "native-exec",
        command: ["rm", "-rf", "/workspace/build"],
        cwd: "/workspace",
        parsedCmd: [],
        reason: "Clean the build folder",
      }),
      answer: { decision: { denied: { rejection: "User declined the request." } } },
    },
    {
      scenario: "refuse-legacy-patch",
      method: "applyPatchApproval",
      request: (scenario: string) => ({
        conversationId: `${scenario}-thread`,
        callId: "native-patch",
        reason: "Write outside the workspace",
        grantRoot: "/etc",
        fileChanges: { "/etc/hosts": { type: "add", content: "127.0.0.1 example.com\n" } },
      }),
      answer: { decision: { denied: { rejection: "User declined the request." } } },
    },
  ] as const;

  it.effect.each(refused)("refuses $method without asking the app", (testCase) =>
    Effect.gen(function* () {
      const result = yield* runTurn(
        transcript({
          scenario: testCase.scenario,
          ...("before" in testCase ? { before: testCase.before(testCase.scenario) } : {}),
          method: testCase.method,
          request: testCase.request(testCase.scenario),
          answer: testCase.answer,
        }),
      );
      assert.deepEqual(result.statuses, ["completed"]);
    }),
  );

  it.effect.each([
    {
      // Codex's own approval before a third-party MCP tool runs.
      scenario: "fieldless-tool-call",
      meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"] },
    },
    { scenario: "fieldless-confirmation", meta: undefined },
  ])("accepts a fieldless prompt ($scenario) as Codex did under never", ({ scenario, meta }) =>
    Effect.gen(function* () {
      const result = yield* runTurn(
        transcript({
          scenario,
          request: {
            ...nativeIds(scenario),
            serverName: "github",
            mode: "form",
            message: 'Allow the github MCP server to run tool "create_issue"?',
            ...(meta === undefined ? {} : { _meta: meta }),
            requestedSchema: { type: "object", properties: {} },
          },
          answer: { action: "accept", content: {} },
        }),
      );
      assert.deepEqual(result.statuses, ["completed"]);
    }),
  );
});
