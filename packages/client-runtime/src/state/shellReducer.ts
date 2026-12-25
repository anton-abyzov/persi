import {
  OrchestrationProjectShell,
  OrchestrationV2ThreadShell,
  RepositoryIdentity,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
} from "@specweave-studio/contracts";
import * as Schema from "effect/Schema";

const sameThreadShell = Schema.toEquivalence(OrchestrationV2ThreadShell);
const sameProjectShell = Schema.toEquivalence(OrchestrationProjectShell);
// Absent (not read yet) and null (no repository) are different answers.
const sameRepositoryIdentity = Schema.toEquivalence(
  Schema.UndefinedOr(Schema.NullOr(RepositoryIdentity)),
);

// Shell deltas arrive several times a second per streaming thread, over lists of
// thousands. One index scan finds the row, a copy replaces it, and a list that
// does not hold the id keeps its identity so subscribers comparing by
// reference skip the update.
function indexOfId<T extends { readonly id: unknown }>(items: ReadonlyArray<T>, id: unknown) {
  for (let index = 0; index < items.length; index += 1) {
    if (items[index]!.id === id) return index;
  }
  return -1;
}

function upsertAt<T>(items: ReadonlyArray<T>, index: number, item: T): ReadonlyArray<T> {
  if (index === -1) return [...items, item];
  const next = items.slice();
  next[index] = item;
  return next;
}

function upsertById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  item: T,
): ReadonlyArray<T> {
  return upsertAt(items, indexOfId(items, item.id), item);
}

function withoutIds<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  ids: ReadonlySet<unknown>,
): ReadonlyArray<T> {
  return items.some((item) => ids.has(item.id)) ? items.filter((item) => !ids.has(item.id)) : items;
}

function withoutId<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  id: unknown,
): ReadonlyArray<T> {
  return indexOfId(items, id) === -1 ? items : items.filter((item) => item.id !== id);
}

function retainRepositoryIdentity(
  previous: OrchestrationProjectShell | undefined,
  next: OrchestrationProjectShell,
): OrchestrationProjectShell {
  if (
    next.repositoryIdentity == null &&
    previous?.repositoryIdentity != null &&
    next.workspaceRoot !== null &&
    previous.workspaceRoot === next.workspaceRoot
  ) {
    return { ...next, repositoryIdentity: previous.repositoryIdentity };
  }
  return next;
}

export interface MergeShellSnapshotOptions {
  /**
   * Metadata-only enrichment refresh: structure and sequence never change;
   * listed roots accept identity exactly (including null).
   * Omit this options object for authoritative HTTP/initial WebSocket snapshots.
   */
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}

/**
 * Merge an incoming full shell snapshot into prior client state.
 *
 * Authoritative snapshots (no options) replace structure and sequence even when
 * lower than cache, while retaining a prior non-null identity when the candidate
 * is still unresolved/null for the same root.
 *
 * Enrichment snapshots (options present) only patch repository identity for
 * matching current projects. They never replace projects, threads, archives,
 * or sequence, regardless of the incoming snapshot sequence.
 */
export function mergeShellSnapshotProjects(
  previous: OrchestrationV2ShellSnapshot | null | undefined,
  next: OrchestrationV2ShellSnapshot,
  options?: MergeShellSnapshotOptions,
): OrchestrationV2ShellSnapshot {
  if (previous === null || previous === undefined) {
    return next;
  }

  if (options !== undefined) {
    const resolvedRoots = new Set(options.resolvedRepositoryIdentityRoots);
    const nextById = new Map(next.projects.map((project) => [project.id, project] as const));
    // Servers repeat this every minute for every root, mostly with the same answer. A
    // project that says the same keeps its object, and with it the whole snapshot:
    // otherwise every list on screen renders again to show nothing new.
    let changed = false;
    const projects = previous.projects.map((project) => {
      const candidate = nextById.get(project.id);
      if (candidate === undefined || candidate.workspaceRoot !== project.workspaceRoot) {
        return project;
      }
      const accepted =
        (project.workspaceRoot !== null && resolvedRoots.has(project.workspaceRoot)) ||
        (project.repositoryIdentity == null && candidate.repositoryIdentity != null);
      if (
        !accepted ||
        sameRepositoryIdentity(project.repositoryIdentity, candidate.repositoryIdentity)
      ) {
        return project;
      }
      changed = true;
      return { ...project, repositoryIdentity: candidate.repositoryIdentity };
    });
    return changed ? { ...previous, projects } : previous;
  }

  const previousById = new Map(previous.projects.map((project) => [project.id, project] as const));
  return {
    ...next,
    projects: next.projects.map((project) =>
      retainRepositoryIdentity(previousById.get(project.id), project),
    ),
  };
}

/** Applies one committed V2 shell delta while preserving active/archive exclusivity. */
export function applyShellStreamEvent(
  snapshot: OrchestrationV2ShellSnapshot,
  event: Exclude<
    OrchestrationV2ShellStreamItem,
    { readonly kind: "snapshot" } | { readonly kind: "synchronized" }
  >,
): OrchestrationV2ShellSnapshot {
  if (event.sequence <= snapshot.snapshotSequence) return snapshot;

  switch (event.kind) {
    case "project.updated": {
      // Enrichment is async. A project mutation can land with null
      // repositoryIdentity while an earlier snapshot already resolved it.
      // Keep the prior identity for the same workspace root so multi-env
      // grouping does not split until a full snapshot refresh arrives.
      const previous = snapshot.projects.find((project) => project.id === event.project.id);
      const project = retainRepositoryIdentity(previous, event.project);
      if (previous !== undefined && sameProjectShell(previous, project)) {
        return { ...snapshot, snapshotSequence: event.sequence };
      }
      return {
        ...snapshot,
        projects: upsertById(snapshot.projects, project),
        snapshotSequence: event.sequence,
      };
    }
    case "project.removed":
      return {
        ...snapshot,
        projects: withoutId(snapshot.projects, event.projectId),
        snapshotSequence: event.sequence,
      };
    case "thread.updated": {
      const ancestors =
        event.location === "active" && event.ancestors !== undefined && event.ancestors.length > 0
          ? event.ancestors
          : null;
      // An unchanged shell keeps its object and the list, so subscribers that
      // compare by reference skip the update. Only the cursor moves.
      if (event.location === "active") {
        let nextThreads = snapshot.threads;
        if (ancestors === null) {
          const index = indexOfId(nextThreads, event.thread.id);
          if (index !== -1 && sameThreadShell(nextThreads[index]!, event.thread)) {
            return { ...snapshot, snapshotSequence: event.sequence };
          }
          return {
            ...snapshot,
            threads: upsertAt(nextThreads, index, event.thread),
            archivedThreads: withoutId(snapshot.archivedThreads, event.thread.id),
            snapshotSequence: event.sequence,
          };
        }
        const restoredIds = new Set<string>([event.thread.id]);
        for (const ancestor of ancestors) {
          restoredIds.add(ancestor.id);
          const index = indexOfId(nextThreads, ancestor.id);
          if (index === -1 || !sameThreadShell(nextThreads[index]!, ancestor)) {
            nextThreads = upsertAt(nextThreads, index, ancestor);
          }
        }
        const targetIndex = indexOfId(nextThreads, event.thread.id);
        if (targetIndex === -1 || !sameThreadShell(nextThreads[targetIndex]!, event.thread)) {
          nextThreads = upsertAt(nextThreads, targetIndex, event.thread);
        }
        const archivedThreads = withoutIds(snapshot.archivedThreads, restoredIds);
        return {
          ...snapshot,
          threads: nextThreads,
          archivedThreads,
          snapshotSequence: event.sequence,
        };
      }
      return {
        ...snapshot,
        threads: withoutId(snapshot.threads, event.thread.id),
        // The archive has its own bounded query/subscription. Older servers may
        // still send archive-located deltas here; remove them from the normal
        // shell instead of growing its persisted cache again.
        archivedThreads: withoutId(snapshot.archivedThreads, event.thread.id),
        snapshotSequence: event.sequence,
      };
    }
    case "thread.removed":
      return {
        ...snapshot,
        threads: withoutId(snapshot.threads, event.threadId),
        archivedThreads: withoutId(snapshot.archivedThreads, event.threadId),
        snapshotSequence: event.sequence,
      };
    default:
      return snapshot;
  }
}
