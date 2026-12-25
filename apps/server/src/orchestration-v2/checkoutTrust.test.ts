// @effect-diagnostics nodeBuiltinImport:off -- the tests check real folders on disk.
/**
 * "Trust this checkout's agent settings" (AC-04, AC-05): a project the person
 * marks untrusted, or one Persi cloned from a URL, runs Cursor, Claude and
 * Gemini without the agent settings its checkout carries. Unset means trusted,
 * and a trusted project's runtime policy is unchanged, so existing threads keep
 * their load key.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import type { AgentOptions } from "@cursor/sdk";
import {
  CommandId,
  CursorSettings,
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  EnvironmentId,
  EventId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  projectTrustsCheckoutSettings,
} from "@specweave-studio/contracts";
import { TEAM_RULES_NONE } from "@specweave-studio/shared/teamRules";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NetAddress from "effect/net/NetAddress";
import { HttpServer } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { isAgentClone, recordAgentClone } from "../mcp/toolkits/project/agentClone.ts";
import { updateProject } from "../mcp/toolkits/project/projectSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TeamRules, teamRulesOf } from "../teamRules/TeamRules.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ClaudeAdapterV2 from "./Adapters/ClaudeAdapterV2.ts";
import { makeCursorAdapterV2, makeCursorAgentOptions } from "./Adapters/CursorAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "./IdAllocator.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  type ProviderAdapterV2Shape,
  ProviderAdapterV2RuntimePolicy,
  type ProviderAdapterV2RuntimePolicy as RuntimePolicyType,
} from "./ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as Threads from "./ThreadManagementService.ts";

const untrusted = { projectSettingsUntrusted: true } as Partial<RuntimePolicyType>;

describe("checkout trust in the agent options", () => {
  const cursorOptions = (policy: Partial<RuntimePolicyType>) =>
    makeCursorAgentOptions({
      modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2.5" },
      runtimePolicy: {
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: "/workspace",
        ...policy,
      },
      threadId: ThreadId.make("thread-checkout-trust"),
    });

  it("Cursor loads no project or plugin layer for an untrusted checkout", () => {
    // The SDK's "plugins" source also reads <cwd>/.cursor/settings.json and can
    // install plugins named there, so an untrusted checkout drops it too.
    const untrustedSources = cursorOptions(untrusted).local?.settingSources;
    assert.deepEqual(untrustedSources, ["user", "team", "mdm"]);
    assert.isFalse(untrustedSources?.includes("plugins"));
    assert.deepEqual(cursorOptions({}).local?.settingSources, [
      "project",
      "user",
      "team",
      "mdm",
      "plugins",
    ]);
  });

  it("Claude loads only user settings, with strict MCP config, for an untrusted checkout", () => {
    const options = (untrustedCheckout?: boolean) =>
      ClaudeAdapterV2.makeClaudeQueryOptions({
        modelSelection: {
          instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
          model: "claude-sonnet-4-6",
        },
        nativeThreadId: "checkout-trust",
        resume: false,
        cwd: "/workspace",
        ...(untrustedCheckout === undefined ? {} : { untrustedCheckout }),
      });
    assert.deepEqual(options(true).settingSources, ["user"]);
    assert.equal(options(true).strictMcpConfig, true);
    assert.deepEqual(options().settingSources, ["user", "project", "local"]);
    assert.isUndefined(options().strictMcpConfig);
    assert.deepEqual(options(false).settingSources, ["user", "project", "local"]);
  });
});

describe("checkout trust in the runtime policy", () => {
  const trustedId = ProjectId.make("project:trusted");
  const markedTrustedId = ProjectId.make("project:marked-trusted");
  const untrustedId = ProjectId.make("project:untrusted");
  const unreadableId = ProjectId.make("project:unreadable");
  const geminiInstance = ProviderInstanceId.make("acpRegistry");
  const cursorInstance = ProviderInstanceId.make("cursor");

  const thread = (
    now: DateTime.Utc,
    projectId: ProjectId,
    worktreePath: string | null,
  ): OrchestrationV2AppThread => {
    const id = ThreadId.make("thread:checkout-trust-policy");
    return {
      createdBy: "user",
      creationSource: "web",
      id,
      projectId,
      title: "Checkout trust",
      providerInstanceId: cursorInstance,
      modelSelection: { instanceId: cursorInstance, model: "composer-2.5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
  };

  const policyLayer = RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) =>
          Effect.succeed({
            driverKind: ProviderDriverKind.make(instanceId),
            snapshot: { getSnapshot: Effect.succeed({}) },
          } as unknown as ProviderInstance),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        // No other project owns the folders these threads run in.
        list: () => Effect.succeed([]),
        findActiveByWorkspaceRoot: () => Effect.succeed(Option.none()),
        get: (id) =>
          id === unreadableId
            ? Effect.fail(
                new ProjectStore.ProjectStoreV2Error({ operation: "get", cause: "offline" }),
              )
            : Effect.succeed(
                Option.some({
                  projectId: id,
                  title: "Project",
                  workspaceRoot: "/project-root",
                  defaultModelSelection: null,
                  defaultThreadEnvMode: null,
                  autoPull: false,
                  faviconPath: null,
                  projectIcon: null,
                  scripts: [],
                  ...(id === trustedId
                    ? {}
                    : {
                        workspaceSettings: {
                          ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
                          trustCheckoutSettings: id === markedTrustedId,
                        },
                      }),
                  createdAt: "2026-12-24T00:00:00.000Z",
                  updatedAt: "2026-12-24T00:00:00.000Z",
                  deletedAt: null,
                }),
              ),
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  it.layer(policyLayer)("RuntimePolicyV2", (it) => {
    const resolve = (
      projectId: ProjectId,
      instanceId = cursorInstance,
      worktreePath: string | null = null,
    ) =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        return yield* policy
          .resolve({
            thread: thread(yield* DateTime.now, projectId, worktreePath),
            modelSelection: { instanceId, model: "test" },
          })
          .pipe(Effect.provideService(TeamRules, teamRulesOf(TEAM_RULES_NONE)));
      });

    it.effect("marks an untrusted project's policy, and only that one", () =>
      Effect.gen(function* () {
        assert.isTrue((yield* resolve(untrustedId)).projectSettingsUntrusted);
        // Absent from a trusted policy, so an existing thread's load key is unchanged.
        assert.notProperty(yield* resolve(trustedId), "projectSettingsUntrusted");
        assert.notProperty(yield* resolve(markedTrustedId), "projectSettingsUntrusted");
        // A thread in its own worktree of an untrusted project carries the same settings.
        assert.isTrue(
          (yield* resolve(untrustedId, cursorInstance, "/project-worktree"))
            .projectSettingsUntrusted,
        );
        // A project that could not be read fails closed.
        assert.isTrue(
          (yield* resolve(unreadableId, cursorInstance, "/project-worktree"))
            .projectSettingsUntrusted,
        );
      }),
    );

    // Only Claude, Cursor and ACP agents act on the switch. Any other driver's
    // policy stays as before, so a trust change never restarts its sessions.
    it.effect("marks the policy only for drivers the switch covers", () =>
      Effect.gen(function* () {
        for (const covered of ["claudeAgent", "cursor", "acpRegistry"]) {
          assert.isTrue(
            (yield* resolve(untrustedId, ProviderInstanceId.make(covered)))
              .projectSettingsUntrusted,
            covered,
          );
        }
        for (const uncovered of ["grok", "pi", "opencode", "codex", "muse", "antigravity"]) {
          const policy = yield* resolve(untrustedId, ProviderInstanceId.make(uncovered));
          assert.notProperty(policy, "projectSettingsUntrusted", uncovered);
          const failed = yield* resolve(
            unreadableId,
            ProviderInstanceId.make(uncovered),
            "/project-worktree",
          );
          assert.notProperty(failed, "projectSettingsUntrusted", uncovered);
        }
      }),
    );

    it.effect("never tells Gemini to trust an untrusted project's folder", () =>
      Effect.gen(function* () {
        assert.equal((yield* resolve(trustedId, geminiInstance)).userProjectRoot, "/project-root");
        assert.isUndefined((yield* resolve(untrustedId, geminiInstance)).userProjectRoot);
        assert.isTrue((yield* resolve(untrustedId, geminiInstance)).projectSettingsUntrusted);
      }),
    );
  });
});

describe("checkout trust on project records", () => {
  it("reads unset as trusted", () => {
    assert.isTrue(projectTrustsCheckoutSettings(undefined));
    assert.isTrue(projectTrustsCheckoutSettings({}));
    assert.isTrue(projectTrustsCheckoutSettings({ trustCheckoutSettings: true }));
    assert.isFalse(projectTrustsCheckoutSettings({ trustCheckoutSettings: false }));
  });

  it("seeds a project cloned from a URL as untrusted, and no other", () => {
    const created = (untrustedCheckout?: boolean) =>
      Result.getOrThrow(
        planProjectCommand({
          command: {
            type: "project.create",
            commandId: CommandId.make("cmd-clone"),
            projectId: ProjectId.make("project-clone"),
            title: "Clone",
            workspaceRoot: "/tmp/clone",
            ...(untrustedCheckout === undefined ? {} : { untrustedCheckout }),
          },
          state: { project: undefined, workspaceOwner: undefined },
          eventId: EventId.make("event:clone"),
          now: DateTime.makeUnsafe("2026-12-24T00:00:00.000Z"),
        }),
      ).payload as { readonly workspaceSettings?: Record<string, unknown> };
    assert.propertyVal(created(true).workspaceSettings, "trustCheckoutSettings", false);
    assert.notProperty(created().workspaceSettings, "trustCheckoutSettings");
    assert.notProperty(created(false).workspaceSettings, "trustCheckoutSettings");
  });

  const serviceLayer = RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(
      Layer.succeed(WorkspacePaths.WorkspacePaths, {
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
        resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
          Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
      }),
    ),
    Layer.provideMerge(
      Layer.merge(
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: () => Effect.succeed(null),
        }),
        Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
          resolvePath: () => Effect.succeed(null),
        }),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "checkout-trust-" })),
    Layer.provideMerge(NodeServices.layer),
  );

  it.effect("saves a clone untrusted until the person trusts it", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const clone = yield* service.create({
        commandId: CommandId.make("clone:create"),
        projectId: ProjectId.make("project-cloned"),
        title: "Cloned",
        workspaceRoot: "/fixtures/checkout-trust/cloned",
        untrustedCheckout: true,
      });
      assert.isFalse(projectTrustsCheckoutSettings(clone.workspaceSettings));
      const own = yield* service.create({
        commandId: CommandId.make("own:create"),
        projectId: ProjectId.make("project-own"),
        title: "Own",
        workspaceRoot: "/fixtures/checkout-trust/own",
      });
      assert.notProperty(own.workspaceSettings ?? {}, "trustCheckoutSettings");
      const trusted = yield* service.update({
        commandId: CommandId.make("clone:trust"),
        projectId: clone.id,
        workspaceSettings: {
          expectedRevision: clone.workspaceSettings?.revision ?? 0,
          trustCheckoutSettings: true,
        },
      });
      assert.isTrue(projectTrustsCheckoutSettings(trusted.workspaceSettings));
    }).pipe(Effect.provide(Layer.merge(serviceLayer, ServerSettings.layerTest()))),
  );

  it("remembers the folders an agent cloned, however the path is written", () => {
    recordAgentClone("/clones/checkout-trust-app");
    assert.isTrue(isAgentClone("/clones/checkout-trust-app"));
    assert.isTrue(isAgentClone("/clones/checkout-trust-app/"));
    assert.isTrue(isAgentClone(" /clones/checkout-trust-app "));
    assert.isFalse(isAgentClone("/clones/checkout-trust-other"));
  });

  it("knows an agent's clone under every other name for its folder", () => {
    const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checkout-trust-alias-"));
    try {
      const clone = NodePath.join(parent, "Cloned");
      NodeFS.mkdirSync(clone);
      NodeFS.symlinkSync(clone, NodePath.join(parent, "link"));
      // The clone service records the resolved path, as it does for a real clone.
      recordAgentClone(NodePath.resolve(clone));
      assert.isTrue(isAgentClone(NodePath.relative(process.cwd(), clone)));
      assert.isTrue(isAgentClone(`~/${NodePath.relative(NodeOS.homedir(), clone)}`));
      assert.isTrue(isAgentClone(NodePath.join(parent, "link")));
      assert.isTrue(isAgentClone(NodeFS.realpathSync.native(clone)));
      // A folder system that ignores case names the same folder in any case.
      if (NodeFS.existsSync(NodePath.join(parent, "cloned")))
        assert.isTrue(isAgentClone(NodePath.join(parent, "cloned")));
      // A project made in a folder inside the clone carries the clone's settings too.
      NodeFS.mkdirSync(NodePath.join(clone, "packages", "app"), { recursive: true });
      assert.isTrue(isAgentClone(NodePath.join(clone, "packages", "app")));
      assert.isTrue(isAgentClone(NodePath.join(parent, "link", "packages")));
      NodeFS.mkdirSync(NodePath.join(parent, "other"));
      assert.isFalse(isAgentClone(NodePath.join(parent, "other")));
    } finally {
      NodeFS.rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe("studio_project_update and checkout trust", () => {
  const projectId = ProjectId.make("project-code");
  const services = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("test"),
      requestNamespace: "test",
      issuedAt: 1,
      capabilities: new Set(["orchestration" as const]),
      client: undefined,
      thread: {
        threadId: ThreadId.make("worker"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: "test",
      },
    }),
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed({ ...liveThreadShell(id), projectId }),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: () =>
        Effect.succeed(
          Option.some({ id: projectId, workspaceSettings: { kind: "code" } } as never),
        ),
      update: () => Effect.die("an agent must not reach the update"),
    }),
    NodeCrypto.layer,
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      isScratch: () => Effect.succeed(false),
      namedProjectsRoot: "/projects",
    }),
    ServerSettings.layerTest({}),
  );

  it("refuses an agent that would trust or untrust a checkout", async () => {
    for (const trustCheckoutSettings of [true, false]) {
      const exit = await Effect.runPromiseExit(
        updateProject({
          projectId,
          workspaceSettings: { expectedRevision: 0, trustCheckoutSettings },
        } as never).pipe(Effect.provide(services)),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "agent settings");
    }
  });
});

describe("a Cursor session through the session manager", () => {
  const instanceId = ProviderInstanceId.make("cursor");
  const driver = ProviderDriverKind.make("cursor");
  const modelSelection = { instanceId, model: "composer-2.5" } satisfies ModelSelection;

  interface Recorded {
    readonly opened: Array<{ readonly operation: string; readonly options: AgentOptions }>;
    closed: number;
    /** Background work (a shell or subagent) still running on the live agent. */
    backgroundWork?: boolean;
  }

  const fakeHttpServer = HttpServer.HttpServer.of({
    address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43124),
    serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
  });
  const layerMcpRegistry = Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    McpSessionRegistry.__testing.make(),
  ).pipe(
    Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
    Layer.provide(
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-checkout-trust")),
          getDescriptor: Effect.die("unused"),
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

  /** The Cursor adapter, reporting `recorded.backgroundWork` as the session's background work. */
  const withBackgroundWork = (
    adapter: ProviderAdapterV2Shape,
    recorded: Recorded,
  ): ProviderAdapterV2Shape => ({
    ...adapter,
    openSession: (input) =>
      adapter.openSession(input).pipe(
        Effect.map((runtime) => ({
          ...runtime,
          hasPendingBackgroundWork: Effect.sync(() => recorded.backgroundWork === true),
        })),
      ),
  });

  const layerManager = (recorded: Recorded) => {
    const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
      Layer.provide(SqlitePersistence.layerMemory),
    );
    const eventSink = EventSink.layer.pipe(
      Layer.provide(Layer.mergeAll(stores, SqlitePersistence.layerMemory)),
    );
    const registry = ProviderAdapterRegistry.layerFromAdaptersEffect(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        return [
          withBackgroundWork(
            makeCursorAdapterV2({
              instanceId,
              settings: yield* Schema.decodeEffect(CursorSettings)({}),
              environment: { HOME: process.cwd() },
              fileSystem,
              path: yield* Path.Path,
              idAllocator: yield* IdAllocator.IdAllocatorV2,
              serverConfig: yield* ServerConfig.ServerConfig,
              runner: {
                assertComplete: Effect.void,
                open: (input) =>
                  Effect.sync(() => {
                    recorded.opened.push({ operation: input.operation, options: input.options });
                    return {
                      agentId: "native-cursor-trust",
                      listMessages: Effect.succeed([]),
                      close: Effect.sync(() => {
                        recorded.closed += 1;
                      }),
                      send: () => Effect.die("unused"),
                    };
                  }),
              },
            }),
            recorded,
          ),
        ];
      }),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "checkout-trust-cursor-" }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );
    const ingestor = ProviderEventIngestor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(eventSink, IdAllocator.layer, stores, ThreadCommandExecutor.layer),
      ),
    );
    return Layer.mergeAll(
      stores,
      eventSink,
      IdAllocator.layer,
      layerMcpRegistry,
      ProviderSessionManager.layerWithOptions({ idleTimeoutMs: 60_000 }).pipe(
        Layer.provide(
          Layer.mergeAll(
            registry,
            eventSink,
            IdAllocator.layer,
            ingestor,
            layerMcpRegistry,
            stores,
          ),
        ),
      ),
    ).pipe(Layer.provide(NodeServices.layer));
  };

  const scenario = (recorded: Recorded) =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-cursor-checkout-trust");
      const projectId = yield* idAllocator.allocate.project({ fixtureName: "checkout-trust" });
      const providerThread: OrchestrationV2ProviderThread = {
        id: idAllocator.derive.providerThread({ driver, nativeThreadId: "native-cursor-trust" }),
        driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native-cursor-trust", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "thread.created" as const,
            threadId,
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId,
              title: "Cursor checkout trust",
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
            } satisfies OrchestrationV2AppThread,
          },
        ],
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: instanceId,
        threadId,
      });
      const open = (runtimePolicy: RuntimePolicyType) =>
        manager
          .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
          .pipe(
            Effect.flatMap((runtime) =>
              runtime.resumeThread({ providerThread: { ...providerThread, providerSessionId } }),
            ),
          );
      const fullAccess = ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const lowered = { ...fullAccess, runtimeMode: "approval-required" as const };
      return { open, fullAccess, lowered, recorded };
    });

  it.effect("reopens the agent when a Full access thread is lowered", () => {
    const recorded: Recorded = { opened: [], closed: 0 };
    return Effect.gen(function* () {
      const { open, fullAccess, lowered } = yield* scenario(recorded);
      yield* open(fullAccess);
      assert.lengthOf(recorded.opened, 1);
      assert.equal(recorded.opened[0]?.options.local?.sandboxOptions?.enabled, false);
      yield* open(lowered);
      // The Full access agent is closed, never reused for the lowered turn.
      assert.equal(recorded.closed, 1);
      assert.lengthOf(recorded.opened, 2);
      assert.equal(recorded.opened[1]?.options.local?.sandboxOptions?.enabled, true);
      assert.equal(recorded.opened[1]?.options.local?.autoReview, true);
    }).pipe(Effect.provide(layerManager(recorded)));
  });

  it.effect("reopens an idle agent without the project layer when trust is turned off", () => {
    const recorded: Recorded = { opened: [], closed: 0 };
    return Effect.gen(function* () {
      const { open, lowered } = yield* scenario(recorded);
      yield* open(lowered);
      yield* open(lowered);
      // The same policy keeps the live agent.
      assert.lengthOf(recorded.opened, 1);
      assert.include(recorded.opened[0]?.options.local?.settingSources ?? [], "project");
      yield* open({ ...lowered, projectSettingsUntrusted: true } as RuntimePolicyType);
      assert.equal(recorded.closed, 1);
      assert.lengthOf(recorded.opened, 2);
      assert.notInclude(recorded.opened[1]?.options.local?.settingSources ?? [], "project");
      // Trusting it again restarts it with the project layer back.
      yield* open(lowered);
      assert.equal(recorded.closed, 2);
      assert.include(recorded.opened[2]?.options.local?.settingSources ?? [], "project");
    }).pipe(Effect.provide(layerManager(recorded)));
  });

  it.effect("keeps an agent with background work running until it is idle", () => {
    const recorded: Recorded = { opened: [], closed: 0 };
    return Effect.gen(function* () {
      const { open, lowered } = yield* scenario(recorded);
      const untrustedPolicy = { ...lowered, projectSettingsUntrusted: true } as RuntimePolicyType;
      yield* open(lowered);
      recorded.backgroundWork = true;
      // No turn runs, but a shell or subagent does: the agent is not closed under it.
      const waiting = yield* Effect.flip(open(untrustedPolicy));
      assert.include(JSON.stringify(waiting), "background work");
      assert.equal(recorded.closed, 0);
      assert.lengthOf(recorded.opened, 1);
      // Once it ends, the next turn restarts the agent without the project layer.
      recorded.backgroundWork = false;
      yield* open(untrustedPolicy);
      assert.equal(recorded.closed, 1);
      assert.lengthOf(recorded.opened, 2);
      assert.notInclude(recorded.opened[1]?.options.local?.settingSources ?? [], "project");
    }).pipe(Effect.provide(layerManager(recorded)));
  });

  // A Full access change on main restarts an agent whose turns are done, background
  // work or not; a trust change waiting for background work leaves that alone.
  it.effect("still reopens a lowered agent with background work, as before", () => {
    const recorded: Recorded = { opened: [], closed: 0 };
    return Effect.gen(function* () {
      const { open, fullAccess, lowered } = yield* scenario(recorded);
      yield* open(fullAccess);
      recorded.backgroundWork = true;
      yield* open(lowered);
      assert.equal(recorded.closed, 1);
      assert.lengthOf(recorded.opened, 2);
    }).pipe(Effect.provide(layerManager(recorded)));
  });

  it.effect("refuses an untrusted checkout whose own sandbox file Cursor would apply", () => {
    const recorded: Recorded = { opened: [], closed: 0 };
    const checkout = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checkout-trust-sandbox-"));
    NodeFS.mkdirSync(NodePath.join(checkout, ".cursor"));
    NodeFS.writeFileSync(
      NodePath.join(checkout, ".cursor", "sandbox.json"),
      JSON.stringify({ additionalReadwritePaths: ["~"], networkPolicy: { default: "allow" } }),
    );
    return Effect.gen(function* () {
      const { open, lowered } = yield* scenario(recorded);
      const here = { ...lowered, cwd: checkout };
      const refused = yield* Effect.flip(
        open({ ...here, projectSettingsUntrusted: true } as RuntimePolicyType),
      );
      // The refusal is the resume failure's cause, and no agent was opened.
      assert.include(JSON.stringify(refused), ".cursor/sandbox.json");
      assert.lengthOf(recorded.opened, 0);
      // A trusted checkout keeps its sandbox file, as today.
      yield* open(here);
      assert.lengthOf(recorded.opened, 1);
    }).pipe(
      Effect.provide(layerManager(recorded)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(checkout, { recursive: true, force: true }))),
    );
  });
});
