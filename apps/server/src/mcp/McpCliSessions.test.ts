// Drives real MCP HTTP sessions against a loopback server (1716 AC-01).
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { Tool, Toolkit } from "effect/ai";
import { HttpRouter, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import { openStudioMcpSession } from "../cli/studioMcpClient.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";

const threadA = ThreadId.make("thread-cli-a");
const threadB = ThreadId.make("thread-cli-b");
const project = ProjectId.make("project:cli");
const providerInstanceId = ProviderInstanceId.make("codex");
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-cli-sessions")),
  getDescriptor: Effect.die("unused"),
});

const whoAmI = Schema.Struct({ threadId: Schema.String, credential: Schema.String });
const ProbeToolkit = Toolkit.make(
  // Listed for the CLI credential: reads a thread of the caller's project.
  Tool.make("studio_thread_read", {
    description: "Reports the calling thread and credential class.",
    parameters: Schema.Struct({ threadId: Schema.optional(ThreadId) }),
    success: whoAmI,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
  // Not listed: only the agent's own credential reaches it.
  Tool.make("delegate_task", {
    description: "Acts as the calling thread.",
    success: whoAmI,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
);

const report = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map((scope) => ({
    threadId: scope.thread?.threadId ?? "none",
    credential: scope.thread?.credential ?? "native",
  })),
);

/** The error a call failed with; undefined when it succeeded. */
const refusalOf = <E>(call: Effect.Effect<unknown, E>) =>
  call.pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => undefined }));

const startServer = Effect.gen(function* () {
  const scope = yield* Scope.make();
  const layerRegistry = Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    McpSessionRegistry.__testing.makeActive({}),
  ).pipe(Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)));
  const layerThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (id) =>
      Effect.succeed({ ...liveThreadShell(id), projectId: project, providerInstanceId }),
    getThreadRecords: () => Effect.succeed({ runs: [], turnItems: [] } as never),
  });
  const layerServer = HttpRouter.serve(
    McpHttpServer.toolkitRegistration(
      ProbeToolkit,
      McpToolAccess.toLayer(ProbeToolkit, {
        studio_thread_read: McpToolAccess.reads(() => report),
        delegate_task: McpToolAccess.actsAsCaller(() => report),
      }),
    ).pipe(Layer.provideMerge(McpHttpServer.layerMcpTransport), Layer.provide(layerThreads)),
    { disableListenLog: true, disableLogger: true },
  ).pipe(
    Layer.provideMerge(layerRegistry),
    Layer.provideMerge(
      NodeHttpServer.layer(() => NodeHttp.createServer(), { port: 0, host: "127.0.0.1" }),
    ),
  );
  const context = yield* Layer.buildWithScope(layerServer, scope);
  const address = Context.get(context, HttpServer.HttpServer).address;
  return {
    registry: Context.get(context, McpSessionRegistry.McpSessionRegistry),
    endpoint: `http://127.0.0.1:${NetAddress.isInetAddress(address) ? address.port : 0}/mcp`,
    stop: Scope.close(scope, Exit.void),
  };
});

it.effect("runs concurrent CLI sessions beside the agent's own session without displacing it", () =>
  Effect.gen(function* () {
    const server = yield* startServer;
    const issue = (threadId: ThreadId) =>
      server.registry.issue({ threadId, providerInstanceId, capabilities: new Set() });
    const a = (yield* issue(threadA)).config;
    const b = (yield* issue(threadB)).config;

    const agentA = yield* openStudioMcpSession({
      endpoint: server.endpoint,
      authorization: a.authorizationHeader,
    });
    expect(yield* agentA.callTool("delegate_task")).toEqual({
      threadId: threadA,
      credential: "native",
    });

    // Two CLI sessions of thread A at once, and one of thread B.
    const [cliA1, cliA2, cliB] = yield* Effect.all(
      [a, a, b].map((config) =>
        openStudioMcpSession({
          endpoint: server.endpoint,
          authorization: config.cliAuthorizationHeader!,
        }),
      ),
      { concurrency: "unbounded" },
    );
    const reads = yield* Effect.all(
      [cliA1!, cliA2!, cliB!, cliA1!].map((session) => session.callTool("studio_thread_read")),
      { concurrency: "unbounded" },
    );
    expect(reads).toEqual([
      { threadId: threadA, credential: "cli" },
      { threadId: threadA, credential: "cli" },
      { threadId: threadB, credential: "cli" },
      { threadId: threadA, credential: "cli" },
    ]);

    // The CLI credential cannot reach what only the agent's own credential may.
    const refused = yield* refusalOf(cliA1!.callTool("delegate_task"));
    expect(refused?.code).toBe("capability_denied");

    // The agent's own session is untouched by them: same session, same identity.
    expect(yield* agentA.callTool("delegate_task")).toEqual({
      threadId: threadA,
      credential: "native",
    });
    expect(yield* agentA.callTool("studio_thread_read")).toEqual({
      threadId: threadA,
      credential: "native",
    });

    // Revoking the agent's session ends its CLI sessions too.
    yield* server.registry.revokeProviderSession(a.providerSessionId);
    const afterRevoke = yield* refusalOf(cliA2!.callTool("studio_thread_read"));
    expect(afterRevoke?.kind).toBe("unauthorized");
    expect(yield* cliB!.callTool("studio_thread_read")).toEqual({
      threadId: threadB,
      credential: "cli",
    });
    yield* server.stop;
  }).pipe(Effect.provide(NodeServices.layer)),
);
