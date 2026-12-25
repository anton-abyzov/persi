import { useMemo } from "react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@specweave-studio/client-runtime/state/shell";
import type { ThreadId } from "@specweave-studio/contracts";
import type { ThreadLinkTarget } from "@specweave-studio/client-runtime/state/threads";
import { presentArchivedSnapshot, useArchivedThreadSnapshots } from "../lib/archivedThreadsState";
import {
  useThreadLinkTargets,
  useThreadShells,
  useThreadShellsForProjectRefs,
} from "../state/entities";
import { HostIds } from "./threadRows";
import { departedLinkSeats, projectExecutionScopes, logicalProjectThreads } from "./projectDomain";

const NO_PROJECTS: readonly EnvironmentProject[] = [];

interface ArchivedIndex {
  readonly rows: readonly EnvironmentThreadShell[];
  /** Where each thread stands in `rows`, by machine. */
  readonly at: ReadonlyMap<string, ReadonlyMap<string, number>>;
}
const archivedIndexes = new WeakMap<readonly EnvironmentThreadShell[], ArchivedIndex>();

/** Kept with the archive answer: only the live rows change between two merges. */
function archivedIndex(archived: readonly EnvironmentThreadShell[]): ArchivedIndex {
  const kept = archivedIndexes.get(archived);
  if (kept) return kept;
  const rows: EnvironmentThreadShell[] = [];
  const at = new Map<string, Map<string, number>>();
  for (const row of archived) {
    let ids = at.get(row.environmentId);
    if (!ids) at.set(row.environmentId, (ids = new Map()));
    const place = ids.get(row.id);
    if (place === undefined) ids.set(row.id, rows.push(row) - 1);
    else rows[place] = row;
  }
  const index = { rows, at };
  archivedIndexes.set(archived, index);
  return index;
}

/** Archived rows first, live rows replacing them: a reopened thread shows its live state. */
export function mergeShells(
  archived: readonly EnvironmentThreadShell[],
  live: readonly EnvironmentThreadShell[],
): EnvironmentThreadShell[] {
  const { rows, at } = archivedIndex(archived);
  const merged = rows.slice();
  for (const row of live) {
    const place = at.get(row.environmentId)?.get(row.id);
    if (place === undefined) merged.push(row);
    else merged[place] = row;
  }
  return merged;
}

const mergedShellsCache = new WeakMap<
  readonly EnvironmentThreadShell[],
  WeakMap<readonly EnvironmentThreadShell[], readonly EnvironmentThreadShell[]>
>();

function mergeShellsShared(
  archived: readonly EnvironmentThreadShell[],
  live: readonly EnvironmentThreadShell[],
): readonly EnvironmentThreadShell[] {
  let byLive = mergedShellsCache.get(archived);
  if (!byLive) {
    byLive = new WeakMap();
    mergedShellsCache.set(archived, byLive);
  }
  let merged = byLive.get(live);
  if (!merged) {
    merged = mergeShells(archived, live);
    byLive.set(live, merged);
  }
  return merged;
}

const mergedLinkTargetsCache = new WeakMap<
  readonly EnvironmentThreadShell[],
  WeakMap<readonly ThreadLinkTarget[], Map<string, readonly ThreadLinkTarget[]>>
>();

function mergeLinkTargetsShared(
  archived: readonly EnvironmentThreadShell[],
  liveLinkTargets: readonly ThreadLinkTarget[],
  environmentId: string,
): readonly ThreadLinkTarget[] {
  if (archived.length === 0) return liveLinkTargets;
  let byLive = mergedLinkTargetsCache.get(archived);
  if (!byLive) {
    byLive = new WeakMap();
    mergedLinkTargetsCache.set(archived, byLive);
  }
  let byEnv = byLive.get(liveLinkTargets);
  if (!byEnv) {
    byEnv = new Map();
    byLive.set(liveLinkTargets, byEnv);
  }
  let cached = byEnv.get(environmentId);
  if (cached) return cached;
  const rows = new Map<string, ThreadLinkTarget>();
  for (const row of archived) if (row.environmentId === environmentId) rows.set(row.id, row);
  if (rows.size === 0) {
    byEnv.set(environmentId, liveLinkTargets);
    return liveLinkTargets;
  }
  for (const row of liveLinkTargets) rows.set(row.id, row);
  cached = [...rows.values()];
  byEnv.set(environmentId, cached);
  return cached;
}

/**
 * Only the threads that belong to one of the project's own scopes, archived or live.
 * The right panel's every-host list is for placing an open thread; anything counted
 * as the project's own, such as its artifacts, reads this instead.
 */
export function ownProjectShells(
  shells: readonly EnvironmentThreadShell[],
  refs: readonly { readonly environmentId: string; readonly projectId: string }[],
): EnvironmentThreadShell[] {
  const own = new HostIds();
  for (const ref of refs) own.add(ref.environmentId, ref.projectId);
  return shells.filter((shell) => own.has(shell.environmentId, shell.projectId));
}

/**
 * A project's threads. Live rows come from the project's own shell list, so an
 * update to another project's thread renders nothing here. Every host's threads
 * are read only while `withEveryThread` is set: the right panel needs them to
 * place an open thread, a subagent or a fork, whatever project it names.
 */
export function useProjectThreadInventory(
  project: EnvironmentProject,
  iconCheckouts: readonly EnvironmentProject[],
  mainCoordinatorId: ThreadId | null,
  withEveryThread = true,
  /** Every project the window has loaded: a linked seat's own view of the link. */
  loadedProjects: readonly EnvironmentProject[] = NO_PROJECTS,
) {
  // A string, so an unrelated project's update keeps the scopes as they are.
  const departedKey = useMemo(
    () => departedLinkSeats(project, iconCheckouts, loadedProjects).join("\n"),
    [project, iconCheckouts, loadedProjects],
  );
  const executionScopes = useMemo(() => {
    const departed = new Set(departedKey.split("\n"));
    return projectExecutionScopes(project, iconCheckouts).filter(
      (scope) => !departed.has(`${scope.environmentId}:${scope.projectId}`),
    );
  }, [project, iconCheckouts, departedKey]);
  const archived = useArchivedThreadSnapshots([
    ...new Set(executionScopes.map((scope) => scope.environmentId)),
  ]);
  // Presented once globally per archive answer and shared across kept project views.
  const archivedRows = useMemo(() => {
    if (archived.snapshots.length === 0) return [] as readonly EnvironmentThreadShell[];
    if (archived.snapshots.length === 1) {
      const entry = archived.snapshots[0]!;
      return presentArchivedSnapshot(entry.environmentId, entry.snapshot);
    }
    return archived.snapshots.flatMap((entry) =>
      presentArchivedSnapshot(entry.environmentId, entry.snapshot),
    );
  }, [archived.snapshots]);
  const projectRefs = useMemo(
    () =>
      executionScopes.map((scope) => ({
        environmentId: scope.environmentId,
        projectId: scope.projectId,
      })),
    [executionScopes],
  );
  const projectLive = useThreadShellsForProjectRefs(projectRefs);
  const everyLive = useThreadShells(withEveryThread);
  // Narrow archived rows to this project before merging so we never build a full-host Map per project.
  const ownArchived = useMemo(
    () => (archivedRows.length === 0 ? archivedRows : ownProjectShells(archivedRows, projectRefs)),
    [archivedRows, projectRefs],
  );
  const projectShells = useMemo(
    () => (ownArchived.length === 0 ? projectLive : mergeShells(ownArchived, projectLive)),
    [ownArchived, projectLive],
  );
  const shells = useMemo(() => {
    if (!withEveryThread) return projectShells;
    if (archivedRows.length === 0) return everyLive;
    return mergeShellsShared(archivedRows, everyLive);
  }, [withEveryThread, archivedRows, everyLive, projectShells]);
  const workers = useMemo(
    () =>
      logicalProjectThreads(
        projectShells,
        executionScopes.map((scope) =>
          scope.environmentId === project.environmentId && scope.projectId === project.id
            ? { ...scope, coordinatorThreadId: mainCoordinatorId }
            : scope,
        ),
        Boolean(project.workspaceSettings?.logicalProject),
      ),
    [projectShells, executionScopes, project, mainCoordinatorId],
  );
  // What a link in the project's messages may name: any thread of its host, live or not.
  const liveLinkTargets = useThreadLinkTargets(project.environmentId);
  const linkTargets = useMemo(
    () => mergeLinkTargetsShared(archivedRows, liveLinkTargets, project.environmentId),
    [archivedRows, liveLinkTargets, project.environmentId],
  );
  return { executionScopes, archived, shells, projectShells, workers, linkTargets };
}
