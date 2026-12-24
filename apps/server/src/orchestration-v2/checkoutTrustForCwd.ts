/**
 * "Trust this checkout's agent settings" for a folder rather than a thread.
 * A workspace scan (skills and slash commands) names only a folder, so the
 * folder's project is found here and judged by RuntimePolicy's own rule:
 * the project whose root is the folder, else the closest project root (a
 * folderless project's managed folder) or live thread worktree that holds it.
 * Each folder is judged as written and by its real path. A failed read is
 * untrusted.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { realPathOrSelf } from "../project/checkoutRemote.ts";
import { managedProjectWorkspaces } from "../project/ProjectRuntimeRoot.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { isInsideFolder, projectSettingsUntrustedOf } from "./RuntimePolicy.ts";

interface Owner {
  readonly folder: string;
  readonly project: ProjectStore.ProjectRow | null;
}

/** The project of the closest owner folder that holds `cwd`. */
const closestOwner = (owners: ReadonlyArray<Owner>, cwd: string) =>
  owners
    .filter((owner) => isInsideFolder(owner.folder, cwd))
    .toSorted(
      (a, b) => b.folder.replace(/[\\/]+$/u, "").length - a.folder.replace(/[\\/]+$/u, "").length,
    )[0]?.project ?? null;

const ownersOf = Effect.fn("checkoutTrust.ownersOf")(function* (baseDir: string | undefined) {
  const rows = yield* (yield* ProjectStore.ProjectStoreV2).list();
  // Brought up to date from the last read, so a thread made a moment ago counts.
  const shell = yield* (yield* ProjectionStore.ProjectionStoreV2).getShellSnapshot({
    maxAgeMs: 0,
  });
  // A project root (a project with none owns its managed folder, old place or
  // new), or a live thread's worktree (a worktree set's repositories sit below
  // its folder).
  return [
    ...rows.flatMap((row): ReadonlyArray<Owner> =>
      row.workspaceRoot !== null
        ? [{ folder: row.workspaceRoot, project: row }]
        : baseDir === undefined
          ? []
          : managedProjectWorkspaces(baseDir, row.projectId).map((folder) => ({
              folder,
              project: row,
            })),
    ),
    ...[...shell.threads, ...shell.archivedThreads].flatMap((thread): ReadonlyArray<Owner> =>
      thread.deletedAt !== null || thread.worktreePath === null
        ? []
        : [
            {
              folder: thread.worktreePath,
              project: rows.find((row) => row.projectId === thread.projectId) ?? null,
            },
          ],
    ),
  ];
});

const untrustedOf = (project: ProjectStore.ProjectRow | null) =>
  projectSettingsUntrustedOf({ project, failed: false });

/**
 * Whether the folder's owner is untrusted, judged by the path as written and
 * again with links, `.` and `..` resolved in both the folder and every owner,
 * so another spelling of an untrusted folder is untrusted too.
 */
const untrustedForCwd = Effect.fn("checkoutTrust.untrustedForCwd")(function* (
  folder: string,
  baseDir: string | undefined,
) {
  // "/a/b/" is the folder "/a/b".
  const cwd = folder.replace(/(?<=.)[\\/]+$/u, "");
  const root = yield* (yield* ProjectStore.ProjectStoreV2).findActiveByWorkspaceRoot(cwd);
  if (Option.isSome(root) && untrustedOf(root.value)) return true;
  const owners = yield* ownersOf(baseDir);
  if (Option.isNone(root) && untrustedOf(closestOwner(owners, cwd))) return true;
  const real = realPathOrSelf(cwd);
  return untrustedOf(
    closestOwner(
      owners.map((owner) => ({ ...owner, folder: realPathOrSelf(owner.folder) })),
      real,
    ),
  );
});

/**
 * Whether agents must not load the agent settings of the checkout at `cwd`.
 * `baseDir` is the data folder, for projects with no folder of their own.
 */
export const checkoutUntrustedForCwd = (cwd: string, baseDir?: string) =>
  untrustedForCwd(cwd, baseDir).pipe(Effect.catchCause(() => Effect.succeed(true)));

/** The data folder when the server's config is there; tests may build without it. */
export const dataFolder = Effect.serviceOption(ServerConfig.ServerConfig).pipe(
  Effect.map((config) => (Option.isSome(config) ? config.value.baseDir : undefined)),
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
    const baseDir = yield* dataFolder;
    return ProviderRegistry.ProviderRegistry.of({
      ...registry,
      refreshWorkspaceSnapshot: (input) =>
        checkoutUntrustedForCwd(input.cwd, baseDir).pipe(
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
