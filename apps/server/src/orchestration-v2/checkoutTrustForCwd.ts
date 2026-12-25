/**
 * "Trust this checkout's agent settings" for a folder rather than a thread.
 * A workspace scan (skills and slash commands) names only a folder, so the
 * folder's project is found here and judged by RuntimePolicy's own rule:
 * the folder is untrusted when the project whose root it is, or any project
 * root (a folderless project's managed folder) or live thread worktree that
 * holds it, belongs to an untrusted project; a closer trusted owner never
 * shadows an untrusted one around it. Each folder is normalized as the project
 * store saves roots (trimmed, `~` expanded, absolute) and judged as written
 * and by its real path, and a checkout of an untrusted project's repository
 * elsewhere (another worktree of it) is that project's. A failed read is
 * untrusted. RuntimePolicy judges each session's folder here too.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import {
  checkoutSettingsTrusted,
  normalizedFolder,
  realPathOrSelf,
  repositoryAt,
  repositoryOf,
} from "../project/checkoutRemote.ts";
import { managedProjectWorkspaces } from "../project/ProjectRuntimeRoot.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

/**
 * Whether agents must leave the checkout's own agent settings unloaded: its
 * project turned the switch off, an agent-registered one became a clone
 * (`checkoutSettingsTrusted`), or the project could not be read. No project
 * (a folder no project owns) is trusted, as before the switch.
 */
export function projectSettingsUntrustedOf(read: {
  readonly project: OwnerProject | Pick<ProjectStore.ProjectRow, "workspaceSettings"> | null;
  readonly failed: boolean;
}): boolean {
  return read.failed || (read.project !== null && !checkoutSettingsTrusted(read.project));
}

/** What the owner check reads of a project: a store row or a project shell. */
export interface OwnerProject {
  readonly projectId: string;
  readonly workspaceRoot: string | null;
  readonly workspaceSettings?: ProjectStore.ProjectRow["workspaceSettings"] | undefined;
}

/** Whether `candidate` is `folder` or below it, by path text on either separator. */
export function isInsideFolder(folder: string, candidate: string): boolean {
  const base = folder.replace(/[\\/]+$/u, "");
  return (
    candidate === base || candidate.startsWith(`${base}/`) || candidate.startsWith(`${base}\\`)
  );
}

const untrustedOf = (project: OwnerProject | null) =>
  projectSettingsUntrustedOf({ project, failed: false });

interface Owner {
  readonly folder: string;
  readonly project: OwnerProject | null;
}

/**
 * Whether any owner folder that holds `cwd` belongs to an untrusted project.
 * Only otherwise would the closest owner decide, and then it is trusted.
 */
const heldByUntrusted = (owners: ReadonlyArray<Owner>, cwd: string) =>
  owners.some((owner) => isInsideFolder(owner.folder, cwd) && untrustedOf(owner.project));

const ownersOf = Effect.fn("checkoutTrust.ownersOf")(function* (
  rows: ReadonlyArray<OwnerProject>,
  baseDir: string | undefined,
) {
  // Brought up to date from the last read, so a thread made a moment ago counts.
  // Without the projection (the runtime policy's own layer) only project roots own folders.
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const shell = Option.isSome(projections)
    ? yield* projections.value.getShellSnapshot({ maxAgeMs: 0 })
    : { threads: [], archivedThreads: [] };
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

/**
 * Whether an owner of the folder among `rows` is untrusted, judged by the
 * normalized path and again with links resolved in both the folder and every
 * owner, so another spelling of an untrusted folder is untrusted too. `root`
 * is the project whose root is the folder exactly, if any.
 */
const untrustedAmong = Effect.fn("checkoutTrust.untrustedAmong")(function* (
  rows: ReadonlyArray<OwnerProject>,
  root: OwnerProject | undefined,
  cwd: string,
  baseDir: string | undefined,
) {
  if (root !== undefined && untrustedOf(root)) return true;
  const owners = yield* ownersOf(rows, baseDir);
  const spelled = (folder: (path: string) => string) =>
    owners.map((owner) => ({ ...owner, folder: folder(owner.folder) }));
  if (heldByUntrusted(spelled(normalizedFolder), cwd)) return true;
  const real = realPathOrSelf(cwd);
  if (heldByUntrusted(spelled(realPathOrSelf), real)) return true;
  // Another worktree of an untrusted project's repository, wherever it sits
  // (a thread folder of a trusted project, say), checks out the same files.
  const repository = repositoryOf(real);
  return (
    repository !== null &&
    rows.some(
      (row) =>
        row.workspaceRoot !== null &&
        untrustedOf(row) &&
        repositoryAt(row.workspaceRoot) === repository,
    )
  );
});

const untrustedForCwd = Effect.fn("checkoutTrust.untrustedForCwd")(function* (
  folder: string,
  baseDir: string | undefined,
) {
  const cwd = normalizedFolder(folder);
  const projects = yield* ProjectStore.ProjectStoreV2;
  const root = yield* projects.findActiveByWorkspaceRoot(cwd);
  if (Option.isSome(root) && untrustedOf(root.value)) return true;
  return yield* untrustedAmong(yield* projects.list(), Option.getOrUndefined(root), cwd, baseDir);
});

/**
 * checkoutUntrustedForCwd over projects the caller has read already, such as
 * ProjectService's shells, for a caller with no project store. Live thread
 * worktrees count when the projection is there.
 */
export const checkoutUntrustedAmong = (
  rows: ReadonlyArray<OwnerProject>,
  folder: string,
  baseDir?: string,
) => {
  const cwd = normalizedFolder(folder);
  return untrustedAmong(
    rows,
    rows.find((row) => row.workspaceRoot !== null && normalizedFolder(row.workspaceRoot) === cwd),
    cwd,
    baseDir,
  ).pipe(Effect.catchCause(() => Effect.succeed(true)));
};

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
 * checkoutUntrustedForCwd bound to the stores and data folder where it is
 * built, for callers that judge a folder an agent or the CLI registers.
 */
export const folderOwnerUntrustedHere = Effect.gen(function* () {
  const context = yield* Effect.context<ProjectStore.ProjectStoreV2>();
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const baseDir = yield* dataFolder;
  return (folder: string): Effect.Effect<boolean> => {
    const judged = checkoutUntrustedForCwd(folder, baseDir);
    return (
      Option.isSome(projections)
        ? judged.pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projections.value))
        : judged
    ).pipe(Effect.provideContext(context));
  };
});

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
