// @effect-diagnostics nodeBuiltinImport:off -- the test checks a real folder on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@specweave-studio/contracts";
import { TEAM_RULES_NONE } from "@specweave-studio/shared/teamRules";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { managedProjectWorkspace } from "../project/ProjectRuntimeRoot.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TeamRules, teamRulesOf } from "../teamRules/TeamRules.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const projectId = ProjectId.make("project-folderless");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.5",
} satisfies ModelSelection;

const thread = (now: DateTime.Utc): OrchestrationV2AppThread => {
  const id = ThreadId.make("thread:folderless");
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId,
    title: "No folder",
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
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

/** What the project store returns, by project; a project not listed has no folder. */
const storedProjects = new Map<
  ProjectId,
  {
    readonly workspaceRoot: string;
    readonly workspaceSettings?: Partial<typeof DEFAULT_PROJECT_WORKSPACE_SETTINGS>;
  }
>();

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
      get: (id) =>
        Effect.succeed(
          Option.some({
            projectId: id,
            title: "No folder",
            workspaceRoot: storedProjects.get(id)?.workspaceRoot ?? null,
            workspaceSettings: {
              ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
              ...storedProjects.get(id)?.workspaceSettings,
            },
            defaultModelSelection: null,
            defaultThreadEnvMode: null,
            autoPull: false,
            faviconPath: null,
            projectIcon: null,
            scripts: [],
            createdAt: "2026-12-04T00:00:00.000Z",
            updatedAt: "2026-12-04T00:00:00.000Z",
            deletedAt: null,
          }),
        ),
    }),
  ),
);

it.layer(
  policyLayer.pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "runtime-policy-folderless-" }),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
)("RuntimePolicyV2 for a project with no folder", (it) => {
  it.effect("runs its threads in the project's app-managed folder, made on first use", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const expected = managedProjectWorkspace(baseDir, projectId);
      assert.isFalse(NodeFS.existsSync(expected));
      const resolved = yield* policy
        .resolve({ thread: thread(yield* DateTime.now), modelSelection })
        .pipe(Effect.provideService(TeamRules, teamRulesOf(TEAM_RULES_NONE)));
      assert.equal(resolved.cwd, expected);
      assert.notEqual(resolved.cwd, NodeOS.homedir());
      assert.isTrue(NodeFS.statSync(expected).isDirectory());
      // Only the owner may enter it.
      assert.equal(NodeFS.statSync(expected).mode & 0o077, 0);
    }),
  );
});

it.layer(
  policyLayer.pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "runtime-policy-missing-folder-" }),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
)("RuntimePolicyV2 for a project whose folder is missing", (it) => {
  /** A folder of this test's own, with a path in it where the project folder would be. */
  const missingRoot = Effect.map(
    Effect.acquireRelease(
      Effect.sync(() =>
        NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "policy-missing-folder-")),
        ),
      ),
      (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    ),
    (dir) => NodePath.join(dir, "studio-host"),
  );
  const resolveFor = (
    id: ProjectId,
    patch: Partial<OrchestrationV2AppThread> = {},
    selection: ModelSelection = modelSelection,
  ) =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      return yield* policy
        .resolve({
          thread: { ...thread(yield* DateTime.now), projectId: id, ...patch },
          modelSelection: selection,
        })
        .pipe(Effect.provideService(TeamRules, teamRulesOf(TEAM_RULES_NONE)));
    });

  it.effect("runs root and coordinator threads in the app folder until the folder is back", () =>
    Effect.gen(function* () {
      const root = yield* missingRoot;
      const id = ProjectId.make("project-1");
      const coordinatorThreadId = ThreadId.make("project-coordinator:project-1");
      storedProjects.set(id, { workspaceRoot: root, workspaceSettings: { coordinatorThreadId } });
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const runFolder = managedProjectWorkspace(baseDir, id);
      const missing = { path: root, reason: "deleted", firstMissing: root, runFolder } as const;

      const rootThread = yield* resolveFor(id);
      assert.equal(rootThread.cwd, runFolder);
      assert.deepEqual(rootThread.missingProjectFolder, missing);
      const coordinator = yield* resolveFor(id, { id: coordinatorThreadId });
      assert.isTrue(coordinator.isCoordinator);
      assert.equal(coordinator.cwd, runFolder);
      assert.deepEqual(coordinator.missingProjectFolder, missing);
      // A thread with its own worktree does not move.
      const worktreePath = NodePath.join(NodePath.dirname(root), "worktree");
      const inWorktree = yield* resolveFor(id, { worktreePath });
      assert.equal(inWorktree.cwd, worktreePath);
      assert.isUndefined(inWorktree.missingProjectFolder);
      assert.isFalse(NodeFS.existsSync(root));

      NodeFS.mkdirSync(root);
      const back = yield* resolveFor(id);
      assert.equal(back.cwd, root);
      assert.isUndefined(back.missingProjectFolder);
    }),
  );

  it.effect("keeps a narrow conversation's writes in the app folder, not the missing path", () =>
    Effect.gen(function* () {
      const root = yield* missingRoot;
      const id = ProjectId.make("project-narrow");
      storedProjects.set(id, {
        workspaceRoot: root,
        workspaceSettings: { kind: "personal", narrowConversations: true },
      });
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const runFolder = managedProjectWorkspace(baseDir, id);
      const resolved = yield* resolveFor(
        id,
        {},
        { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-test" },
      );
      assert.equal(resolved.cwd, runFolder);
      assert.deepEqual(resolved.noShell, { writableRoot: runFolder });
    }),
  );

  it.effect("never widens a narrow conversation's writes to its bound checkout", () =>
    Effect.gen(function* () {
      const root = yield* missingRoot;
      const checkout = NodePath.join(NodePath.dirname(root), "checkout");
      NodeFS.mkdirSync(checkout);
      const id = ProjectId.make("project-narrow-bound");
      storedProjects.set(id, {
        workspaceRoot: root,
        workspaceSettings: { kind: "personal", narrowConversations: true },
      });
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const resolved = yield* resolveFor(
        id,
        { worktreePath: checkout },
        { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-test" },
      );
      assert.equal(resolved.cwd, checkout);
      assert.deepEqual(resolved.noShell, { writableRoot: managedProjectWorkspace(baseDir, id) });
      assert.isFalse(NodeFS.existsSync(root));
    }),
  );
});

it.layer(Layer.merge(policyLayer, NodeServices.layer))(
  "RuntimePolicyV2 without a known data folder",
  (it) => {
    it.effect("refuses the turn instead of running it somewhere else", () =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const refused = yield* policy
          .resolve({ thread: thread(yield* DateTime.now), modelSelection })
          .pipe(Effect.provideService(TeamRules, teamRulesOf(TEAM_RULES_NONE)), Effect.flip);
        assert.include(String(refused.cause), "no folder");
      }),
    );
  },
);
