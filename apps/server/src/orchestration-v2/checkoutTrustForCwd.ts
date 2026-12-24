/**
 * "Trust this checkout's agent settings" for a folder rather than a thread.
 * A workspace scan (skills and slash commands) names only a folder, so the
 * folder's project is found here and judged by RuntimePolicy's own rule:
 * the project whose root is the folder, else the thread whose worktree it
 * is, else the nearest project root above it. A failed read is untrusted.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { isInsideFolder, projectSettingsUntrustedOf } from "./RuntimePolicy.ts";

const projectForCwd = Effect.fn("checkoutTrust.projectForCwd")(function* (cwd: string) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const root = yield* projects.findActiveByWorkspaceRoot(cwd);
  if (Option.isSome(root)) return root.value;
  const rows = yield* projects.list();
  // Brought up to date from the last read, so a thread made a moment ago counts.
  const shell = yield* (yield* ProjectionStore.ProjectionStoreV2).getShellSnapshot({
    maxAgeMs: 0,
  });
  const thread = [...shell.threads, ...shell.archivedThreads].find(
    (candidate) => candidate.deletedAt === null && candidate.worktreePath === cwd,
  );
  if (thread !== undefined) {
    return rows.find((row) => row.projectId === thread.projectId) ?? null;
  }
  const nearest = rows
    .filter((row) => row.workspaceRoot !== null && isInsideFolder(row.workspaceRoot, cwd))
    .toSorted((a, b) => (b.workspaceRoot?.length ?? 0) - (a.workspaceRoot?.length ?? 0));
  return nearest[0] ?? null;
});

/** Whether agents must not load the agent settings of the checkout at `cwd`. */
export const checkoutUntrustedForCwd = (cwd: string) =>
  projectForCwd(cwd).pipe(
    Effect.map((project) => ({ project, failed: false })),
    Effect.catchCause(() => Effect.succeed({ project: null, failed: true })),
    Effect.map(projectSettingsUntrustedOf),
  );

/**
 * The provider registry with each workspace scan told its folder's trust.
 * Provided above the project stores, so every caller of the registry there
 * (the client's refresh, sessions, skills screens and rescans) goes through it.
 */
export const layerProviderRegistryCheckoutTrust = Layer.effect(
  ProviderRegistry.ProviderRegistry,
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const context = yield* Effect.context<
      ProjectStore.ProjectStoreV2 | ProjectionStore.ProjectionStoreV2
    >();
    return ProviderRegistry.ProviderRegistry.of({
      ...registry,
      refreshWorkspaceSnapshot: (input) =>
        checkoutUntrustedForCwd(input.cwd).pipe(
          Effect.provideContext(context),
          Effect.flatMap((untrusted) =>
            registry.refreshWorkspaceSnapshot(
              untrusted || input.untrustedCheckout === true
                ? { ...input, untrustedCheckout: true }
                : input,
            ),
          ),
        ),
    });
  }),
);
