import {
  OrchestrationV2ThreadShell,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadId,
} from "@specweave-studio/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Atom } from "effect/reactivity";

import { gated, type BackgroundGate } from "./backgroundGate.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { presentThreadShell } from "./models.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import {
  arrayElementsEqual,
  parseProjectRefCollectionKey,
  parseThreadKey,
  projectKey,
  projectRefCollectionKey,
  threadKey,
  threadRefsEqual,
} from "./entities.ts";
import { replacedPlaces } from "./threadAnswers.ts";

const EMPTY_THREADS: ReadonlyArray<OrchestrationV2ThreadShell> = Object.freeze([]);
const EMPTY_LINK_TARGETS: ReadonlyArray<ThreadLinkTarget> = Object.freeze([]);

/** What a thread link resolves against: which thread it is and its title, never its live state. */
export type ThreadLinkTarget = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "title" | "deletedAt"
>;

function sameLinkTarget(left: ThreadLinkTarget, right: ThreadLinkTarget): boolean {
  return (
    left.id === right.id &&
    left.projectId === right.projectId &&
    left.title === right.title &&
    left.deletedAt === right.deletedAt
  );
}
/** What walking a thread's ancestry reads: who started it and where it came from. */
export type ThreadLineageShell = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "createdBy" | "lineage" | "forkedFrom" | "deletedAt"
>;
const sameLineage = Schema.toEquivalence(OrchestrationV2ThreadShell.fields.lineage);
const sameForkedFrom = Schema.toEquivalence(OrchestrationV2ThreadShell.fields.forkedFrom);
function sameLineageShell(left: ThreadLineageShell, right: ThreadLineageShell): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.id === right.id &&
    left.projectId === right.projectId &&
    left.deletedAt === right.deletedAt &&
    left.createdBy === right.createdBy &&
    sameLineage(left.lineage, right.lineage) &&
    sameForkedFrom(left.forkedFrom, right.forkedFrom)
  );
}
/** What a running thread sends all the time and a list may show a moment later. */
const sameApartFromProgress = Schema.toEquivalence(
  OrchestrationV2ThreadShell.mapFields(
    Struct.omit([
      "updatedAt",
      "activeRunActivityAt",
      "activeWork",
      "latestVisibleMessage",
      "planProgress",
      "itemCount",
      "visibleItemCount",
    ]),
  ),
);
/** Whether a thread waits on another one: that decides the group a list shows it in. */
const sameThreadWait = (
  before: OrchestrationV2ThreadShell["activeWork"],
  after: OrchestrationV2ThreadShell["activeWork"],
) =>
  before?.waitThreadId === after?.waitThreadId &&
  (before?.kind === "thread") === (after?.kind === "thread");
const onlyProgressChangedInThread = (
  shown: OrchestrationV2ThreadShell,
  next: OrchestrationV2ThreadShell,
) => sameThreadWait(shown.activeWork, next.activeWork) && sameApartFromProgress(shown, next);
/** Whether two states of a list differ only in how far its running threads have come. */
function onlyProgressChanged(
  shown: ReadonlyArray<OrchestrationV2ThreadShell>,
  next: ReadonlyArray<OrchestrationV2ThreadShell>,
): boolean {
  const replaced = replacedPlaces(shown, next);
  return (
    replaced !== null &&
    replaced.every((place) => onlyProgressChangedInThread(shown[place]!, next[place]!))
  );
}
/**
 * A list's shells, kept by place: an update makes only the ones it replaced, and the same
 * list comes back while none of those it shows changed.
 */
function keptShells(
  shows: (thread: OrchestrationV2ThreadShell) => boolean,
  shellOf: (thread: OrchestrationV2ThreadShell) => EnvironmentThreadShell,
) {
  let threads = EMPTY_THREADS;
  /** Where each shell's thread stands in `threads`. */
  let places: ReadonlyArray<number> = [];
  let shells: ReadonlyArray<EnvironmentThreadShell> = [];
  return (next: ReadonlyArray<OrchestrationV2ThreadShell>) => {
    const replaced = replacedPlaces(threads, next);
    if (replaced?.every((place) => shows(threads[place]!) === shows(next[place]!))) {
      if (replaced.some((place) => shows(next[place]!)))
        shells = places.map((place, index) =>
          threads[place] === next[place] ? shells[index]! : shellOf(next[place]!),
        );
    } else {
      const shown = next.flatMap((thread, place) => (shows(thread) ? [place] : []));
      const made = shown.map((place) => shellOf(next[place]!));
      places = shown;
      if (!arrayElementsEqual(shells, made)) shells = made;
    }
    // Last, so that a pass that fails leaves all three as they were.
    threads = next;
    return shells;
  };
}
export function createEnvironmentThreadShellAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  /**
   * Shows the progress of running threads together: in the lists, and in the page of an open
   * thread, which draws the whole conversation for each update.
   */
  readonly listGate?: BackgroundGate;
}) {
  // Point reads and aggregate lists share values without keeping an atom alive
  // for every listed thread. Replaced source objects can be collected.
  const scopedThreads = new WeakMap<
    OrchestrationV2ThreadShell,
    Map<EnvironmentId, EnvironmentThreadShell>
  >();
  const scopedThread = (environmentId: EnvironmentId, thread: OrchestrationV2ThreadShell) => {
    let byEnvironment = scopedThreads.get(thread);
    if (byEnvironment === undefined) {
      byEnvironment = new Map();
      scopedThreads.set(thread, byEnvironment);
    }
    let value = byEnvironment.get(environmentId);
    if (value === undefined) {
      value = presentThreadShell(environmentId, thread);
      byEnvironment.set(environmentId, value);
    }
    return value;
  };

  const environmentThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlyArray<OrchestrationV2ThreadShell> =>
        get(input.snapshotAtom(environmentId))?.threads ?? EMPTY_THREADS,
    ).pipe(Atom.withLabel(`environment-threads:${environmentId}`)),
  );

  const { listGate } = input;
  /** The threads as lists show them. Every list reads these, so lists agree with each other. */
  const listedThreadsAtom =
    listGate === undefined
      ? environmentThreadsAtom
      : Atom.family((environmentId: EnvironmentId) =>
          gated(environmentThreadsAtom(environmentId), listGate, onlyProgressChanged).pipe(
            Atom.withLabel(`environment-listed-threads:${environmentId}`),
          ),
        );

  // Where each thread stands: an update that moves none leaves the index as it was.
  const environmentThreadIndexAtom = Atom.family((environmentId: EnvironmentId) => {
    let threads = EMPTY_THREADS;
    let places: ReadonlyMap<ThreadId, number> = new Map();
    return Atom.make((get) => {
      const next = get(environmentThreadsAtom(environmentId));
      if (replacedPlaces(threads, next) === null)
        places = new Map(next.map((thread, place) => [thread.id, place] as const));
      threads = next;
      const at = places;
      return { get: (threadId: ThreadId) => next[at.get(threadId) ?? -1] };
    }).pipe(Atom.withLabel(`environment-thread-index:${environmentId}`));
  });

  const environmentThreadRefsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ScopedThreadRef> = [];
    return Atom.make((get) => {
      const next = get(listedThreadsAtom(environmentId)).map((thread) => ({
        environmentId,
        threadId: thread.id,
      }));
      if (threadRefsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-thread-refs:${environmentId}`));
  });

  // A message's links are resolved against every thread of its host. Status
  // changes and the server's periodic resends leave this list as it was, so
  // conversations that resolve links do not render again for them.
  const environmentThreadLinkTargetsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ThreadLinkTarget> = EMPTY_LINK_TARGETS;
    return Atom.make((get): ReadonlyArray<ThreadLinkTarget> => {
      const threads = get(listedThreadsAtom(environmentId));
      const next = threads.map((thread) => scopedThread(environmentId, thread));
      if (
        next.length === previous.length &&
        next.every((thread, index) => sameLinkTarget(previous[index]!, thread))
      ) {
        return previous;
      }
      previous =
        next.length === 0
          ? EMPTY_LINK_TARGETS
          : next.map((thread) => ({
              environmentId,
              id: thread.id,
              projectId: thread.projectId,
              title: thread.title,
              deletedAt: thread.deletedAt,
            }));
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-link-targets:${environmentId}`));
  });

  const threadShellAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    const threadAtom = Atom.make(
      (get) => get(environmentThreadIndexAtom(ref.environmentId)).get(ref.threadId) ?? null,
    ).pipe(Atom.withLabel(`environment-thread:${key}`));
    const shownThreadAtom =
      listGate === undefined
        ? threadAtom
        : gated(
            threadAtom,
            listGate,
            (shown, next) =>
              shown !== null && next !== null && onlyProgressChangedInThread(shown, next),
          ).pipe(Atom.withLabel(`environment-shown-thread:${key}`));
    return Atom.make((get) => {
      const source = get(shownThreadAtom);
      return source === null ? null : scopedThread(ref.environmentId, source);
    }).pipe(Atom.withLabel(`environment-thread-shell:${key}`));
  });

  const threadShellsForProjectRefsAtomFamily = Atom.family((key: string) => {
    const refs = new Map(parseProjectRefCollectionKey(key).map((ref) => [projectKey(ref), ref]));
    const lists = [...refs.values()].map(({ environmentId, projectId }) => ({
      threadsAtom: listedThreadsAtom(environmentId),
      shellsOf: keptShells(
        (thread) => thread.projectId === projectId,
        (thread) => scopedThread(environmentId, thread),
      ),
    }));
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      const next = lists.flatMap(({ threadsAtom, shellsOf }) => shellsOf(get(threadsAtom)));
      if (!arrayElementsEqual(previous, next)) previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-shells-for-projects:${key}`));
  });

  let previousThreadRefs: ReadonlyArray<ScopedThreadRef> = [];
  const threadRefsAtom = Atom.make((get) => {
    const refs: ScopedThreadRef[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      refs.push(...get(environmentThreadRefsAtom(environmentId)));
    }
    if (threadRefsEqual(previousThreadRefs, refs)) {
      return previousThreadRefs;
    }
    previousThreadRefs = refs;
    return refs;
  }).pipe(Atom.withLabel("environment-thread-refs"));

  const environmentThreadShellsAtom = Atom.family((environmentId: EnvironmentId) => {
    const shellsOf = keptShells(
      () => true,
      (thread) => scopedThread(environmentId, thread),
    );
    return Atom.make((get) => shellsOf(get(listedThreadsAtom(environmentId)))).pipe(
      Atom.withLabel(`environment-thread-shells:${environmentId}`),
    );
  });
  let previousThreadShells: ReadonlyArray<EnvironmentThreadShell> = [];
  const threadShellsAtom = Atom.make((get) => {
    const next = [...enabledEnvironmentIds(get(input.catalogValueAtom))].flatMap((environmentId) =>
      get(environmentThreadShellsAtom(environmentId)),
    );
    if (!arrayElementsEqual(previousThreadShells, next)) previousThreadShells = next;
    return previousThreadShells;
  }).pipe(Atom.withLabel("environment-thread-shell-list"));

  // Lineage walks (where a link or route opens) read only ancestry, which a
  // streamed update leaves alone. Keep the list while no thread's ancestry
  // changed, so those readers skip the several updates a second a run sends.
  // Only the picked fields are kept, so the list never holds a replaced shell alive.
  let previousLineageShells: ReadonlyArray<ThreadLineageShell> = [];
  const threadLineageShellsAtom = Atom.make((get) => {
    const shells = get(threadShellsAtom);
    let changed = shells.length !== previousLineageShells.length;
    const next = shells.map((thread, index): ThreadLineageShell => {
      const previous = previousLineageShells[index];
      if (previous !== undefined && sameLineageShell(previous, thread)) return previous;
      changed = true;
      return {
        environmentId: thread.environmentId,
        id: thread.id,
        projectId: thread.projectId,
        ...(thread.createdBy === undefined ? {} : { createdBy: thread.createdBy }),
        lineage: thread.lineage,
        forkedFrom: thread.forkedFrom,
        deletedAt: thread.deletedAt,
      };
    });
    if (!changed) return previousLineageShells;
    previousLineageShells = next;
    return previousLineageShells;
  }).pipe(Atom.withLabel("environment-thread-lineage-shells"));

  let previousNavigationShells: ReadonlyArray<EnvironmentThreadShell> = [];
  const navigationThreadShellsAtom = Atom.make((get) => {
    const next: EnvironmentThreadShell[] = [];
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      for (const thread of get(listedThreadsAtom(environmentId))) {
        if (thread.archivedAt !== null || thread.lineage.relationshipToParent === "subagent")
          continue;
        next.push(scopedThread(environmentId, thread));
      }
    }
    if (arrayElementsEqual(previousNavigationShells, next)) return previousNavigationShells;
    previousNavigationShells = next;
    return next;
  }).pipe(Atom.withLabel("environment-navigation-thread-shells"));

  return {
    environmentThreadsAtom,
    environmentThreadRefsAtom,
    environmentThreadLinkTargetsAtom,
    threadRefsAtom,
    threadShellsAtom,
    threadLineageShellsAtom,
    navigationThreadShellsAtom,
    threadShellsForProjectRefsAtom: (refs: ReadonlyArray<ScopedProjectRef>) =>
      threadShellsForProjectRefsAtomFamily(projectRefCollectionKey(refs)),
    threadShellAtom: (ref: ScopedThreadRef) => threadShellAtomFamily(threadKey(ref)),
  };
}
