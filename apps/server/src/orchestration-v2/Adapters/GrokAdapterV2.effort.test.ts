// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  GrokSettings,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@specweave-studio/contracts";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { resolveSelfInvocation } from "@specweave-studio/shared/nodeRuntime";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../../config.ts";
import { execScriptSource, writeFakeCli } from "../../testUtils/fakeCli.ts";
import * as IdAllocator from "../IdAllocator.ts";
import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { makeGrokAdapterV2 } from "./GrokAdapterV2.ts";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
/** Today's Grok CLI speaks ACP v1; the shared mock agent speaks v2. */
const AGENTS = {
  v1: {
    scriptPath: NodePath.join(here, "../../provider/testFixtures/grok-text-mock-agent.mjs"),
    env: {},
  },
  /** v1 before its option update has arrived. */
  v1Late: {
    scriptPath: NodePath.join(here, "../../provider/testFixtures/grok-text-mock-agent.mjs"),
    env: { STUDIO_ACP_HOLD_CONFIG_UPDATES: "1" },
  },
  v2: {
    scriptPath: NodePath.join(here, "../../../scripts/acp-mock-agent.ts"),
    env: { STUDIO_ACP_GROK_CONFIG_OPTIONS: "1" },
  },
} as const;

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "studio-grok-effort-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);

const decodeGrokSettings = Schema.decodeSync(GrokSettings);
const instanceId = ProviderInstanceId.make("grok");
const select = (model: string, reasoningEffort?: string): ModelSelection => ({
  instanceId,
  model,
  ...(reasoningEffort === undefined
    ? {}
    : { options: [{ id: "reasoningEffort", value: reasoningEffort }] }),
});

/**
 * Opens a Grok chat on `selections[0]`, sends one message per selection, and
 * returns what each message asked the agent to run on.
 */
const settingsPerTurn = (
  agent: keyof typeof AGENTS,
  selections: readonly [ModelSelection, ...Array<ModelSelection>],
  /** Reopen the chat in a new process before the first message, as after a restart. */
  reopen = false,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "studio-grok-effort-" });
    const requestLogPath = NodePath.join(directory, "requests.ndjson");
    const binaryPath = writeFakeCli({
      directory: NodePath.join(directory, "bin"),
      name: "grok",
      env: {
        ...AGENTS[agent].env,
        STUDIO_ACP_REQUEST_LOG_PATH: requestLogPath,
        STUDIO_ACP_PROMPT_RESPONSE_TEXT: "Done.",
      },
      source: execScriptSource({ scriptPath: AGENTS[agent].scriptPath }),
    });
    const threadId = ThreadId.make(`grok-effort-${agent}`);
    const adapter = makeGrokAdapterV2({
      instanceId,
      settings: decodeGrokSettings({ binaryPath }),
      environment: process.env,
      hostPlatform: yield* HostProcessPlatform,
      childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
      crypto: yield* Crypto.Crypto,
      fileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig: yield* ServerConfig.ServerConfig,
      selfInvocation: yield* resolveSelfInvocation(),
    });
    const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const open = (name: string) =>
      adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`grok-effort-${agent}-${name}`),
        modelSelection: selections[0],
        runtimePolicy,
      });
    const first = yield* open("first");
    const opened = yield* first.ensureThread({
      threadId,
      modelSelection: selections[0],
      runtimePolicy,
    });
    const runtime = reopen ? yield* open("second") : first;
    const providerThread = reopen
      ? yield* runtime.resumeThread({
          providerThread: opened,
          modelSelection: selections[0],
          runtimePolicy,
        })
      : opened;
    for (const [index, modelSelection] of selections.entries()) {
      const ordinal = index + 1;
      const now = yield* DateTime.now;
      const suffix = `${threadId}:${ordinal}`;
      yield* runtime.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make(`project:${threadId}`),
          title: "Grok effort",
          providerInstanceId: instanceId,
          modelSelection,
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
        runId: RunId.make(`run:${suffix}`),
        runOrdinal: ordinal,
        providerTurnOrdinal: ordinal,
        attemptId: RunAttemptId.make(`attempt:${suffix}`),
        rootNodeId: NodeId.make(`node:${suffix}`),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`message:${suffix}`),
          text: "Hello.",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
    }

    const turns: Array<ReadonlyArray<string>> = [];
    let settings: Array<string> = [];
    for (const line of NodeFS.readFileSync(requestLogPath, "utf8").trim().split("\n")) {
      const { method, params } = JSON.parse(line);
      if (method === "session/set_model")
        settings.push(`${params.modelId} ${params._meta?.reasoningEffort ?? "-"}`);
      if (method === "session/set_config_option" && params.configId !== "mode")
        settings.push(`${params.configId}=${params.value}`);
      if (method === "session/load") settings.push("load");
      if (method === "session/prompt") {
        turns.push(settings);
        settings = [];
      }
    }
    return turns;
  }).pipe(Effect.scoped, Effect.provide(layerTest));

describe("Grok reasoning effort", () => {
  it.effect("reaches the session at start, on a change, and with a model switch", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* settingsPerTurn("v1", [
          select("grok-5-beta", "max"),
          select("grok-5-beta", "low"),
          select("grok-4.6", "xhigh"),
          select("grok-5-beta", "max"),
        ]),
        [["grok-5-beta max"], ["grok-5-beta low"], ["grok-4.6 xhigh"], ["grok-5-beta max"]],
      );
    }),
  );

  it.effect("is sent again even when Grok's option update is late", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* settingsPerTurn("v1Late", [
          select("grok-4.6", "high"),
          select("grok-4.6", "low"),
          select("grok-4.6", "high"),
        ]),
        [["grok-4.6 high"], ["grok-4.6 low"], ["grok-4.6 high"]],
      );
    }),
  );

  it.effect("applies to the CLI's own default model", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* settingsPerTurn("v1", [select("grok-build", "low")]), [
        ["grok-mock-default low"],
      ]);
    }),
  );

  it.effect("is set again on a chat reloaded after a restart", () =>
    Effect.gen(function* () {
      const [turn] = yield* settingsPerTurn("v1", [select("grok-5-beta", "max")], true);
      assert.deepEqual(turn?.slice(turn.indexOf("load")), ["load", "grok-5-beta max"]);
    }),
  );

  it.effect("sends nothing extra when no effort is chosen", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* settingsPerTurn("v1", [select("grok-5-beta")]), [["grok-5-beta -"]]);
    }),
  );

  it.effect("runs the chat when the model refuses a stale effort", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* settingsPerTurn("v1", [select("grok-4.6", "max")]), [
        ["grok-4.6 max", "grok-4.6 -"],
      ]);
    }),
  );

  it.effect("sets Grok's own effort option on an ACP v2 agent", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* settingsPerTurn("v2", [
          select("grok-5-beta", "max"),
          // Grok 5 Beta has no Extra High.
          select("grok-5-beta", "xhigh"),
        ]),
        [["model=grok-5-beta", "reasoning_effort=max"], []],
      );
    }),
  );
});
