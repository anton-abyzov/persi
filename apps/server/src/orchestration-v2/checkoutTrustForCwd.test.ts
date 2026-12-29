import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId } from "@specweave-studio/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  checkoutUntrustedForCwd,
  layerProviderRegistryCheckoutTrust,
} from "./checkoutTrustForCwd.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

const row = (id: string, workspaceRoot: string | null, trustCheckoutSettings?: boolean) =>
  ({
    projectId: ProjectId.make(id),
    workspaceRoot,
    deletedAt: null,
    workspaceSettings: trustCheckoutSettings === undefined ? null : { trustCheckoutSettings },
  }) as unknown as ProjectStore.ProjectRow;

const rows = [
  row("trusted", "/repos/trusted", true),
  row("unset", "/repos/unset"),
  row("untrusted", "/repos/clone", false),
  row("nested-trusted", "/repos/clone/vendor/lib", true),
  // Two projects on one folder, the trusted one listed first.
  row("tie-trusted", "/repos/tie", true),
  row("tie-untrusted", "/repos/tie", false),
];
const threads = [
  { projectId: "untrusted", worktreePath: "/worktrees/clone-branch", deletedAt: null },
  { projectId: "trusted", worktreePath: "/worktrees/trusted-branch", deletedAt: null },
  { projectId: "untrusted", worktreePath: "/worktrees/deleted", deletedAt: "2026-12-01" },
  // A trusted project's thread working in a nested repository of the untrusted one.
  { projectId: "trusted", worktreePath: "/repos/clone/repositories/app", deletedAt: null },
  // A thread whose project is gone, inside the untrusted project.
  { projectId: "gone", worktreePath: "/repos/clone/orphan", deletedAt: null },
];

const stores = (options?: { readonly failProjects?: boolean; readonly failThreads?: boolean }) =>
  Layer.mergeAll(
    Layer.mock(ProjectStore.ProjectStoreV2)({
      list: () => (options?.failProjects ? Effect.die("unreadable") : Effect.succeed(rows)),
      findActiveByWorkspaceRoot: (root) =>
        options?.failProjects
          ? Effect.die("unreadable")
          : Effect.succeed(Option.fromUndefinedOr(rows.find((r) => r.workspaceRoot === root))),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getShellSnapshot: () =>
        options?.failThreads
          ? Effect.die("unreadable")
          : (Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads,
              archivedThreads: [],
            }) as never),
    }),
  );

it.effect("finds a folder's checkout trust from the project that owns it", () =>
  Effect.gen(function* () {
    const untrusted = (cwd: string) => checkoutUntrustedForCwd(cwd);
    // Trusted and unset projects stay trusted, as before the switch existed.
    assert.isFalse(yield* untrusted("/repos/trusted"));
    assert.isFalse(yield* untrusted("/repos/unset"));
    assert.isTrue(yield* untrusted("/repos/clone"));
    // A folder below a project root, and a thread's own worktree.
    assert.isTrue(yield* untrusted("/repos/clone/packages/app"));
    assert.isTrue(yield* untrusted("/worktrees/clone-branch"));
    assert.isFalse(yield* untrusted("/worktrees/trusted-branch"));
    // A project nested in an untrusted one is untrusted there too.
    assert.isTrue(yield* untrusted("/repos/clone/vendor/lib"));
    // A folder no project owns, or a deleted thread's: no project, so trusted.
    assert.isFalse(yield* untrusted("/elsewhere"));
    assert.isFalse(yield* untrusted("/worktrees/deleted"));
  }).pipe(Effect.provide(stores())),
);

it.effect("judges a folder inside a thread's worktree by that thread's project", () =>
  Effect.gen(function* () {
    const untrusted = (cwd: string) => checkoutUntrustedForCwd(cwd);
    // A worktree set opens pull requests from a repository below the thread folder.
    assert.isTrue(yield* untrusted("/worktrees/clone-branch/repositories/x/repo"));
    assert.isTrue(yield* untrusted("/worktrees/clone-branch/"));
    assert.isTrue(yield* untrusted("/repos/clone/"));
    assert.isFalse(yield* untrusted("/worktrees/trusted-branch/repositories/x/repo"));
    // A thread folder whose name only starts the same is another folder.
    assert.isFalse(yield* untrusted("/worktrees/clone-branch-2"));
    // A deleted thread's folder still belongs to no project.
    assert.isFalse(yield* untrusted("/worktrees/deleted/sub"));
  }).pipe(Effect.provide(stores())),
);

it.effect("never lets a closer trusted owner shadow an untrusted project around it", () =>
  Effect.gen(function* () {
    const untrusted = (cwd: string) => checkoutUntrustedForCwd(cwd);
    // A trusted project's live thread worktree inside the untrusted project.
    assert.isTrue(yield* untrusted("/repos/clone/repositories/app"));
    assert.isTrue(yield* untrusted("/repos/clone/repositories/app/src"));
    assert.isTrue(yield* untrusted("/repos/clone/orphan"));
    // Two projects on one folder: the untrusted one wins.
    assert.isTrue(yield* untrusted("/repos/tie"));
    assert.isTrue(yield* untrusted("/repos/tie/sub"));
    // Trusted and unset projects' folders and threads elsewhere stay trusted.
    assert.isFalse(yield* untrusted("/repos/trusted/sub"));
    assert.isFalse(yield* untrusted("/repos/unset/sub"));
    assert.isFalse(yield* untrusted("/worktrees/trusted-branch/sub"));
  }).pipe(Effect.provide(stores())),
);

it.effect("treats a folder whose project could not be read as untrusted", () =>
  Effect.gen(function* () {
    assert.isTrue(
      yield* checkoutUntrustedForCwd("/repos/trusted").pipe(
        Effect.provide(stores({ failProjects: true })),
      ),
    );
    assert.isTrue(
      yield* checkoutUntrustedForCwd("/worktrees/trusted-branch").pipe(
        Effect.provide(stores({ failThreads: true })),
      ),
    );
  }),
);

it.effect("hands every workspace scan the trust of its folder's project", () =>
  Effect.gen(function* () {
    const seen: Array<{ readonly cwd: string; readonly untrustedCheckout?: boolean }> = [];
    const inner = Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([]),
      refreshWorkspaceSnapshot: (input) =>
        Effect.sync(() => {
          seen.push({
            cwd: input.cwd,
            ...(input.untrustedCheckout === undefined
              ? {}
              : { untrustedCheckout: input.untrustedCheckout }),
          });
          return [];
        }),
    });
    // The shape server.ts uses: the decorated registry wins over the one below it.
    const built = yield* Layer.build(
      Layer.empty.pipe(
        Layer.provideMerge(layerProviderRegistryCheckoutTrust),
        Layer.provideMerge(stores()),
        Layer.provideMerge(inner),
      ),
    );
    const registry = Context.get(built, ProviderRegistry.ProviderRegistry);
    const instanceId = ProviderInstanceId.make("claude");
    yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/repos/clone" });
    yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/repos/trusted", fresh: true });
    yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/worktrees/clone-branch" });
    assert.deepStrictEqual(seen, [
      { cwd: "/repos/clone", untrustedCheckout: true },
      { cwd: "/repos/trusted" },
      { cwd: "/worktrees/clone-branch", untrustedCheckout: true },
    ]);
    // The rest of the registry is the one underneath.
    assert.deepStrictEqual(yield* registry.getProviders, []);
  }).pipe(Effect.scoped),
);
