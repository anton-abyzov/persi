// @effect-diagnostics nodeBuiltinImport:off -- a turn's project folder must be a real one.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  liveDatabaseInstructions,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { currentCliName } from "../cli/cliName.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TeamRules, teamRulesOf } from "../teamRules/TeamRules.ts";
import {
  parseTeamRulesText,
  TEAM_RULES_NONE,
  type TeamRulesState,
} from "@specweave-studio/shared/teamRules";

/** Real folders: a project folder that is not there sends the turn to the app folder. */
const dataFolder = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "runtime-policy-")),
);
const projectRoot = NodePath.join(dataFolder, "project-root");
const scratchRoot = NodePath.join(dataFolder, "scratch");
const fixtureRoot = NodePath.join(dataFolder, "check-fixture");
for (const folder of [projectRoot, scratchRoot, fixtureRoot]) NodeFS.mkdirSync(folder);

const projectId = ProjectId.make("project:runtime-policy");
const temporaryProjectId = ProjectId.make("project:temporary");
const automatedProjectId = ProjectId.make("project:automated");
const scratchProjectId = ProjectId.make("project:scratch");
const fixtureProjectId = ProjectId.make("project:fixture");
const registryInstanceId = ProviderInstanceId.make("acpRegistry");
const personalProjectId = ProjectId.make("project:runtime-policy-personal");
const unreadableProjectId = ProjectId.make("project:runtime-policy-unreadable");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
  readonly projectId?: ProjectId;
  readonly creationSource?: OrchestrationV2AppThread["creationSource"];
  readonly relationshipToParent?: OrchestrationV2AppThread["lineage"]["relationshipToParent"];
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    id: threadId,
    projectId: input.projectId ?? projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: input.relationshipToParent ?? null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

// Grok's instance offers no Auto-accept edits; the Codex instance advertises no
// restriction.
const grokInstanceId = ProviderInstanceId.make("grok");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
]);
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    driverKind: ProviderDriverKind.make(instanceId),
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const layerTest = RuntimePolicy.layerFromProjectStore.pipe(
  Layer.provide(
    Layer.succeed(ServerConfig.ServerConfig, {
      baseDir: dataFolder,
    } as ServerConfig.ServerConfig["Service"]),
  ),
  Layer.provideMerge(
    ServerSettings.layerTest({
      agentInstructions: "Environment rule",
      claudeWorkflowMode: "on-request",
      projectSettingsOverrides: {
        [projectId]: { agentInstructions: "Project rule", claudeWorkflowMode: "disabled" },
      },
    }),
  ),
  Layer.provide(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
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
        id === unreadableProjectId
          ? Effect.fail(
              new ProjectStore.ProjectStoreV2Error({ operation: "get", cause: "offline" }),
            )
          : Effect.succeed(
              Option.some({
                projectId: id,
                title: "Project",
                workspaceRoot:
                  id === scratchProjectId
                    ? scratchRoot
                    : id === fixtureProjectId
                      ? fixtureRoot
                      : projectRoot,
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
                autoPull: false,
                faviconPath: null,
                projectIcon: null,
                scripts: [],
                ...(id === temporaryProjectId
                  ? {
                      workspaceSettings: {
                        ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
                        temporarySessionId: "test",
                      },
                    }
                  : id === scratchProjectId || id === automatedProjectId
                    ? {
                        workspaceSettings: {
                          ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
                          origin:
                            id === scratchProjectId ? ("user" as const) : ("automated" as const),
                        },
                      }
                    : id === fixtureProjectId
                      ? {}
                      : {
                          // A temporary folder alone would read as a check's project.
                          workspaceSettings: {
                            ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
                            origin: "user" as const,
                          },
                        }),
                ...(id === personalProjectId
                  ? {
                      workspaceSettings: {
                        ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
                        kind: "personal" as const,
                        narrowConversations: true,
                      },
                    }
                  : {}),
                createdAt: "2026-06-21T00:00:00.000Z",
                updatedAt: "2026-06-21T00:00:00.000Z",
                deletedAt: null,
              }),
            ),
    }),
  ),
);

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("refuses a turn outside the Team rules instead of lowering it", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const rules = (body: Record<string, unknown>) => {
        const parsed = parseTeamRulesText(JSON.stringify({ version: 1, owner: "Acme", ...body }));
        if (!parsed.ok) throw new Error(parsed.issues.join());
        return teamRulesOf({
          status: "active",
          rules: parsed.rules,
          fingerprint: "3a9f",
          warnings: [],
        });
      };
      const thread = makeThread({ now, worktreePath: "/w", runtimeMode: "full-access" });
      const resolve = (state: Parameters<typeof Effect.provideService>[2]) =>
        policy
          .resolve({ thread, modelSelection })
          .pipe(Effect.provideService(TeamRules, state as never));

      const above = yield* resolve(rules({ agents: { ceiling: "auto" } })).pipe(Effect.flip);
      assert.include(String(above.cause), "Acme's rules allow up to Auto");
      const model = yield* resolve(rules({ ai: { models: ["claude-*"] } })).pipe(Effect.flip);
      assert.include(String(model.cause), "gpt-5.5");
      const held = yield* resolve(teamRulesOf({ status: "hold", issues: ["broken"] })).pipe(
        Effect.flip,
      );
      assert.include(String(held.cause), "paused");

      const allowed = yield* resolve(
        rules({ agents: { ceiling: "full-access" }, ai: { models: ["gpt-*"] } }),
      );
      assert.equal(allowed.runtimeMode, "full-access");
    }),
  );

  it.effect("judges a turn by its own folder, so one repository's rules stay there", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const by = { source: "repository", owner: "Payments" } as const;
      const limited: TeamRulesState = {
        status: "active",
        fingerprint: "machine",
        warnings: [],
        rules: { version: 1, owner: "Payments", agents: { ceiling: "approval-required" } },
        sources: [by],
        setBy: { ceiling: by },
      };
      const rules = teamRulesOf(TEAM_RULES_NONE, {
        "/limited": limited,
        "/paused": {
          status: "hold",
          issues: ["bad"],
          owner: "Payments",
          holdScope: "repository",
        },
      });
      const resolve = (worktreePath: string) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath, runtimeMode: "full-access" }),
            modelSelection,
          })
          .pipe(Effect.provideService(TeamRules, rules));

      const refused = yield* resolve("/limited").pipe(Effect.flip);
      assert.include(String(refused.cause), "Payments's repository rules allow up to Supervised");
      const paused = yield* resolve("/paused").pipe(Effect.flip);
      assert.include(String(paused.cause), "paused in this repository");
      assert.equal((yield* resolve("/elsewhere")).runtimeMode, "full-access");
    }),
  );

  it.effect("refreshes shared instructions and policy on each resumed turn", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const now = yield* DateTime.now;
      const thread = makeThread({ now, worktreePath: "/resumed-worktree" });
      yield* settings.updateSettings({
        agentInstructions: "Updated environment rule",
        projectSettingsOverrides: {
          [projectId]: {
            agentInstructions: "Updated project rule",
            claudeWorkflowMode: "automatic",
          },
        },
      });
      const resolved = yield* policy.resolve({ thread, modelSelection });
      assert.match(
        resolved.agentInstructions ?? "",
        /Updated environment rule[\s\S]*Updated project rule/,
      );
      assert.equal(resolved.claudeWorkflowMode, "automatic");
      yield* settings.updateSettings({
        agentInstructions: "Environment rule",
        projectSettingsOverrides: {
          [projectId]: { agentInstructions: "Project rule", claudeWorkflowMode: "disabled" },
        },
      });
    }),
  );

  it.effect("applies global instructions across projects and chats on new and resumed turns", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const now = yield* DateTime.now;
      const chatsProjectId = ProjectId.make("chats");
      const targets = [
        {
          name: "with-override",
          thread: makeThread({ now, worktreePath: null, projectId }),
          hasOverride: true,
        },
        {
          name: "scratch",
          thread: makeThread({ now, worktreePath: null, projectId: scratchProjectId }),
          hasOverride: false,
        },
        {
          name: "personal",
          thread: makeThread({ now, worktreePath: null, projectId: personalProjectId }),
          hasOverride: false,
        },
        {
          name: "chats",
          thread: makeThread({ now, worktreePath: null, projectId: chatsProjectId }),
          hasOverride: false,
        },
      ] as const;

      // Initial turn across every project/chat receives the global rule.
      for (const target of targets) {
        const resolved = yield* policy.resolve({ thread: target.thread, modelSelection });
        assert.include(resolved.agentInstructions ?? "", "Environment rule", target.name);
        assert.include(
          resolved.agentInstructions ?? "",
          liveDatabaseInstructions(currentCliName()),
          target.name,
        );
        if (target.hasOverride) {
          assert.include(resolved.agentInstructions ?? "", "Project rule", target.name);
        } else {
          assert.notInclude(resolved.agentInstructions ?? "", "Project rule", target.name);
        }
      }

      // Updating global instructions updates resumed turns across every project/chat.
      yield* settings.updateSettings({ agentInstructions: "Updated global compute rule" });
      try {
        for (const target of targets) {
          const resumed = yield* policy.resolve({ thread: target.thread, modelSelection });
          assert.include(
            resumed.agentInstructions ?? "",
            "Updated global compute rule",
            `resumed:${target.name}`,
          );
          assert.notInclude(
            resumed.agentInstructions ?? "",
            "Environment rule",
            `resumed:${target.name}`,
          );
          assert.include(
            resumed.agentInstructions ?? "",
            liveDatabaseInstructions(currentCliName()),
            `resumed:${target.name}`,
          );
          if (target.hasOverride) {
            assert.include(
              resumed.agentInstructions ?? "",
              "Project rule",
              `resumed:${target.name}`,
            );
          }
        }
      } finally {
        yield* settings.updateSettings({ agentInstructions: "Environment rule" });
      }
    }),
  );
  it.effect("uses the project root for local-checkout threads", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolved = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null }),
        modelSelection,
      });
      assert.equal(resolved.cwd, projectRoot);
      assert.isUndefined(resolved.userProjectRoot);
      assert.isTrue(resolved.manualWorktreesBlocked);
      assert.equal(
        resolved.agentInstructions,
        `## Environment instructions\nEnvironment rule\n\n## Project instructions\nProject rule\n\n${liveDatabaseInstructions(currentCliName())}`,
      );
      assert.equal(resolved.claudeWorkflowMode, "disabled");
      assert.equal(resolved.responseStyle, "concise");
    }),
  );

  it.effect("lets a local-checkout thread add worktrees while Use worktrees is on", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const now = yield* DateTime.now;
      const thread = makeThread({ now, worktreePath: null });
      const projectRule = {
        agentInstructions: "Project rule",
        claudeWorkflowMode: "disabled",
      } as const;
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { ...projectRule, defaultThreadEnvMode: "worktree" },
        },
      });
      const resolved = yield* policy.resolve({ thread, modelSelection });
      assert.equal(resolved.cwd, projectRoot);
      assert.isFalse(resolved.manualWorktreesBlocked);
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { ...projectRule, defaultThreadEnvMode: "local" },
        },
      });
      assert.isTrue((yield* policy.resolve({ thread, modelSelection })).manualWorktreesBlocked);
      yield* settings.updateSettings({ projectSettingsOverrides: { [projectId]: projectRule } });
    }),
  );

  it.effect("resolves the response style with a project override over the global choice", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const now = yield* DateTime.now;
      const thread = makeThread({ now, worktreePath: null });
      yield* settings.updateSettings({ responseStyle: "detailed" });
      assert.equal((yield* policy.resolve({ thread, modelSelection })).responseStyle, "detailed");
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: {
            agentInstructions: "Project rule",
            claudeWorkflowMode: "disabled",
            responseStyle: "concise",
          },
        },
      });
      assert.equal((yield* policy.resolve({ thread, modelSelection })).responseStyle, "concise");
      yield* settings.updateSettings({
        responseStyle: "concise",
        projectSettingsOverrides: {
          [projectId]: { agentInstructions: "Project rule", claudeWorkflowMode: "disabled" },
        },
      });
    }),
  );

  it.effect("keeps the old project's clones guarded for a chat that left it", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolved = yield* policy.resolve({
        thread: {
          ...makeThread({ now, worktreePath: "/project-worktree" }),
          projectId: ProjectId.make("chats"),
          leftProject: { projectId, pinnedFolder: null, additionalFolders: [], repositoryIds: [] },
        },
        modelSelection,
      });
      assert.equal(resolved.manualWorktreesBlocked, projectRoot);
    }),
  );

  it.effect("keeps the old project's Use worktrees choice for a chat pinned to its folder", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const now = yield* DateTime.now;
      const projectRule = {
        agentInstructions: "Project rule",
        claudeWorkflowMode: "disabled",
      } as const;
      const thread = {
        ...makeThread({ now, worktreePath: projectRoot }),
        projectId: ProjectId.make("chats"),
        leftProject: {
          projectId,
          pinnedFolder: projectRoot,
          additionalFolders: [],
          repositoryIds: [],
        },
      };
      const blocked = policy
        .resolve({ thread, modelSelection })
        .pipe(Effect.map((resolved) => resolved.manualWorktreesBlocked));
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { ...projectRule, defaultThreadEnvMode: "worktree" },
        },
      });
      assert.isFalse(yield* blocked);
      yield* settings.updateSettings({ projectSettingsOverrides: { [projectId]: projectRule } });
      assert.isTrue(yield* blocked);
    }),
  );

  it.effect("prefers a provisioned worktree over the project root", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolved = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: "/project-worktree" }),
        modelSelection,
      });
      assert.equal(resolved.cwd, "/project-worktree");
      assert.isUndefined(resolved.userProjectRoot);
      // No worktree guard; its git refuses commits in the project folder's clones instead.
      assert.equal(resolved.manualWorktreesBlocked, projectRoot);
      assert.match(resolved.agentInstructions ?? "", /Environment rule[\s\S]*Project rule/);
    }),
  );

  it.effect(
    "only offers workspace trust to ACP in a user project, outside restricted conversations",
    () =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const now = yield* DateTime.now;
        const trust = (id: ProjectId, advisor = false, worktreePath: string | null = null) =>
          policy
            .resolve({
              thread: {
                ...makeThread({ now, projectId: id, worktreePath }),
                ...(advisor ? { purpose: "advisor" as const } : {}),
              },
              modelSelection: { instanceId: registryInstanceId, model: "gemini-test" },
            })
            .pipe(Effect.map((resolved) => resolved.userProjectRoot));
        assert.equal(yield* trust(projectId), projectRoot);
        for (const id of [
          scratchProjectId,
          automatedProjectId,
          temporaryProjectId,
          fixtureProjectId,
          personalProjectId,
        ]) {
          assert.isUndefined(yield* trust(id), id);
        }
        assert.isUndefined(yield* trust(projectId, true));
        assert.isUndefined(yield* trust(projectId, false, "/different"));
        assert.isUndefined(yield* trust(unreadableProjectId, false, projectRoot));
      }),
  );

  it.effect("narrows a personal-assistant conversation on Claude to no shell", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (thread: OrchestrationV2AppThread, instanceId = claudeInstanceId) =>
        policy.resolve({ thread, modelSelection: { instanceId, model: "claude-test" } });

      const conversation = makeThread({ now, worktreePath: null, projectId: personalProjectId });
      assert.deepEqual((yield* resolve(conversation)).noShell, { writableRoot: projectRoot });

      // A conversation bound to another checkout still writes only in the
      // assistant's own folder; the checkout cannot widen the boundary.
      const bound = makeThread({
        now,
        worktreePath: "/elsewhere/checkout",
        projectId: personalProjectId,
      });
      const resolvedBound = yield* resolve(bound);
      assert.equal(resolvedBound.cwd, "/elsewhere/checkout");
      assert.deepEqual(resolvedBound.noShell, { writableRoot: projectRoot });

      // A delegated worker keeps its shell and files.
      const worker = makeThread({
        now,
        worktreePath: null,
        projectId: personalProjectId,
        creationSource: "mcp",
        relationshipToParent: "subagent",
      });
      assert.isUndefined((yield* resolve(worker)).noShell);

      // A provider that cannot enforce the mode stays open; the setting says so.
      assert.isUndefined((yield* resolve(conversation, providerInstanceId)).noShell);

      // An ordinary code project is never narrowed.
      const codeThread = makeThread({ now, worktreePath: null });
      assert.isUndefined((yield* resolve(codeThread)).noShell);
    }),
  );

  it.effect("fails closed to no shell when a conversation's project cannot be read", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const thread = makeThread({
        now,
        worktreePath: "/own/worktree",
        projectId: unreadableProjectId,
      });
      const resolved = yield* policy.resolve({
        thread,
        modelSelection: { instanceId: claudeInstanceId, model: "claude-test" },
      });
      // No project folder to fall back on, so the boundary is the thread's own folder.
      assert.deepEqual(resolved.noShell, { writableRoot: "/own/worktree" });
      assert.isFalse(resolved.manualWorktreesBlocked);
    }),
  );

  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      // A provider that advertises no restriction runs every mode as stored.
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );
});
