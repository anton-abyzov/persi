// @effect-diagnostics nodeBuiltinImport:off -- the folders are real git layouts on disk.
/**
 * A session's checkout trust comes from the closest owner of its folder as
 * well as from the thread's own project (AC-04): a trusted project's thread
 * pointed at an untrusted project's checkout, or at another worktree of its
 * repository, loads none of that checkout's agent settings. A project an
 * agent registered while it was no clone turns untrusted once it becomes one.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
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

import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TeamRules, teamRulesOf } from "../teamRules/TeamRules.ts";
import { checkoutUntrustedForCwd } from "./checkoutTrustForCwd.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const base = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checkout-trust-owner-")),
);
afterAll(() => NodeFS.rmSync(base, { recursive: true, force: true }));
const dir = (...parts: ReadonlyArray<string>) => {
  const made = NodePath.join(base, ...parts);
  NodeFS.mkdirSync(made, { recursive: true });
  return made;
};
const write = (file: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};
const REMOTE = '[core]\n\tbare = false\n[remote "origin"]\n\turl = file:///nonexistent/x.git\n';
const LOCAL = "[core]\n\tbare = false\n";

// A trusted umbrella with an untrusted clone registered inside it.
const umbrella = dir("umb");
write(NodePath.join(umbrella, ".git", "config"), LOCAL);
const nested = dir("umb", "repositories", "x");
write(NodePath.join(nested, ".git", "config"), REMOTE);
// A new worktree of the untrusted clone's repository, outside both folders.
const worktree = dir("worktrees", "x-branch");
write(NodePath.join(nested, ".git", "worktrees", "x-branch", "commondir"), "../..\n");
write(
  NodePath.join(worktree, ".git"),
  `gitdir: ${NodePath.join(nested, ".git", "worktrees", "x-branch")}\n`,
);
// A worktree of the trusted umbrella's own repository.
const umbrellaWorktree = dir("worktrees", "umb-branch");
write(NodePath.join(umbrella, ".git", "worktrees", "umb-branch", "commondir"), "../..\n");
write(
  NodePath.join(umbrellaWorktree, ".git"),
  `gitdir: ${NodePath.join(umbrella, ".git", "worktrees", "umb-branch")}\n`,
);
// Projects an agent registered while they named no remote: one gained one since.
const gainedRemote = dir("gained");
write(NodePath.join(gainedRemote, ".git", "config"), REMOTE);
const stillLocal = dir("still-local");
write(NodePath.join(stillLocal, ".git", "config"), LOCAL);
// The person trusted this clone themselves.
const personTrusted = dir("person-trusted");
write(NodePath.join(personTrusted, ".git", "config"), REMOTE);

const umbrellaId = ProjectId.make("project:umbrella");
const nestedId = ProjectId.make("project:nested");
const gainedId = ProjectId.make("project:gained");
const stillLocalId = ProjectId.make("project:still-local");
const personTrustedId = ProjectId.make("project:person-trusted");
const unsetId = ProjectId.make("project:unset");
const unset = dir("unset");

const row = (
  projectId: ProjectId,
  workspaceRoot: string,
  settings: Record<string, unknown> | null,
): ProjectStore.ProjectRow =>
  ({
    projectId,
    title: "Project",
    workspaceRoot,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    // Saved as the person's own, so a temporary folder is not taken for a check's.
    workspaceSettings: { origin: "user", ...settings },
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    deletedAt: null,
  }) as unknown as ProjectStore.ProjectRow;
const rows = [
  row(umbrellaId, umbrella, { trustCheckoutSettings: true }),
  row(nestedId, nested, { trustCheckoutSettings: false }),
  row(gainedId, gainedRemote, { checkoutTrustUndecided: true }),
  row(stillLocalId, stillLocal, { checkoutTrustUndecided: true }),
  row(personTrustedId, personTrusted, { trustCheckoutSettings: true }),
  row(unsetId, unset, null),
];
const projectStore = Layer.mock(ProjectStore.ProjectStoreV2)({
  get: (id) => Effect.succeed(Option.fromUndefinedOr(rows.find((r) => r.projectId === id))),
  list: () => Effect.succeed(rows),
  findActiveByWorkspaceRoot: (root) =>
    Effect.succeed(Option.fromUndefinedOr(rows.find((r) => r.workspaceRoot === root))),
});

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
  Layer.provideMerge(projectStore),
  Layer.provideMerge(NodeServices.layer),
);

const thread = (
  now: DateTime.Utc,
  projectId: ProjectId,
  worktreePath: string | null,
  instanceId: ProviderInstanceId,
): OrchestrationV2AppThread => {
  const id = ThreadId.make("thread:checkout-owner");
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId,
    title: "Owner",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "test" },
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

it.layer(policyLayer)("the closest owner of a session's folder", (it) => {
  const resolve = (projectId: ProjectId, worktreePath: string | null, instance = "cursor") =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const instanceId = ProviderInstanceId.make(instance);
      return yield* policy
        .resolve({
          thread: thread(yield* DateTime.now, projectId, worktreePath, instanceId),
          modelSelection: { instanceId, model: "test" },
        })
        .pipe(Effect.provideService(TeamRules, teamRulesOf(TEAM_RULES_NONE)));
    });

  it.effect("marks a trusted project's thread in an untrusted checkout untrusted", () =>
    Effect.gen(function* () {
      // existing_worktree at the nested clone's own root.
      assert.isTrue((yield* resolve(umbrellaId, nested)).projectSettingsUntrusted);
      assert.isTrue((yield* resolve(umbrellaId, nested, "claudeAgent")).projectSettingsUntrusted);
      const gemini = yield* resolve(umbrellaId, nested, "acpRegistry");
      assert.isTrue(gemini.projectSettingsUntrusted);
      assert.isUndefined(gemini.userProjectRoot);
      // A new worktree of the clone's repository, under the umbrella's thread folder.
      assert.isTrue((yield* resolve(umbrellaId, worktree)).projectSettingsUntrusted);
      const geminiWorktree = yield* resolve(umbrellaId, worktree, "acpRegistry");
      assert.isUndefined(geminiWorktree.userProjectRoot);
    }),
  );

  it.effect("leaves trusted and unset projects' sessions exactly as before", () =>
    Effect.gen(function* () {
      assert.notProperty(yield* resolve(umbrellaId, null), "projectSettingsUntrusted");
      assert.notProperty(yield* resolve(umbrellaId, umbrellaWorktree), "projectSettingsUntrusted");
      assert.notProperty(yield* resolve(unsetId, null), "projectSettingsUntrusted");
      assert.equal((yield* resolve(umbrellaId, null, "acpRegistry")).userProjectRoot, umbrella);
      assert.equal((yield* resolve(unsetId, null, "acpRegistry")).userProjectRoot, unset);
      // A clone the person trusted stays trusted.
      assert.notProperty(yield* resolve(personTrustedId, null), "projectSettingsUntrusted");
    }),
  );

  it.effect("turns an agent-registered project untrusted once its folder is a clone", () =>
    Effect.gen(function* () {
      assert.isTrue((yield* resolve(gainedId, null)).projectSettingsUntrusted);
      assert.isUndefined((yield* resolve(gainedId, null, "acpRegistry")).userProjectRoot);
      assert.notProperty(yield* resolve(stillLocalId, null), "projectSettingsUntrusted");
    }),
  );

  it.effect("judges a folder scan the same way", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* checkoutUntrustedForCwd(nested));
      assert.isTrue(yield* checkoutUntrustedForCwd(worktree));
      assert.isTrue(yield* checkoutUntrustedForCwd(NodePath.join(worktree, "src")));
      assert.isTrue(yield* checkoutUntrustedForCwd(gainedRemote));
      assert.isFalse(yield* checkoutUntrustedForCwd(umbrella));
      assert.isFalse(yield* checkoutUntrustedForCwd(umbrellaWorktree));
      assert.isFalse(yield* checkoutUntrustedForCwd(stillLocal));
      assert.isFalse(yield* checkoutUntrustedForCwd(personTrusted));
      assert.isFalse(yield* checkoutUntrustedForCwd(unset));
    }).pipe(Effect.provide(projectStore)),
  );
});
