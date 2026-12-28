import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@specweave-studio/client-runtime/state/entities";
import type {
  EnvironmentProject,
  EnvironmentThread,
  EnvironmentThreadShell,
} from "@specweave-studio/client-runtime/state/shell";
import type { ServerConfigFacts } from "@specweave-studio/client-runtime/state/presentation";
import {
  EMPTY_THREAD_HISTORY_META,
  type EnvironmentThreadStatus,
  type ThreadHistoryMeta,
  type ThreadLineageShell,
  type ThreadLinkTarget,
} from "@specweave-studio/client-runtime/state/threads";
import type { ScopedProjectRef, ScopedThreadRef, ServerConfig } from "@specweave-studio/contracts";
import { EnvironmentId, type OrchestrationV2ProjectedTurnItem } from "@specweave-studio/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useContext, useMemo } from "react";
import { SelectedThreadShell, resolveSelectedThreadShell } from "./selectedThreadShell";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useProjectionReader } from "./pageRetention";
import { environmentFacts, type WithoutProviders } from "./presentation";
import { environmentProjects } from "./projects";
import { environmentServerConfigsAtom } from "./server";
import {
  allEnvironmentProjectSnapshotsReadyAtom,
  allEnvironmentShellsBootstrappedAtom,
  environmentShell,
  environmentSnapshotAtom,
  environmentShellReportsAtom,
  type EnvironmentShellReport,
} from "./shell";
import { useAtomValueWhileShown } from "./shownPage";
import { environmentThreadDetails, environmentThreadShells } from "./threads";
import { waitForAtomValue } from "./waitForAtomValue";

const EMPTY_THREAD_REFS: ReadonlyArray<ScopedThreadRef> = Object.freeze([]);
const EMPTY_VISIBLE_TURN_ITEMS: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = Object.freeze([]);

const EMPTY_PROJECT_ATOM = Atom.make<EnvironmentProject | null>(null).pipe(
  Atom.withLabel("web-project:empty"),
);
const EMPTY_THREAD_REFS_ATOM = Atom.make(EMPTY_THREAD_REFS).pipe(
  Atom.withLabel("web-thread-refs:empty"),
);
const EMPTY_THREAD_SHELLS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>(
  Object.freeze([]),
).pipe(Atom.withLabel("web-thread-shells:empty"));
const EMPTY_THREAD_LINK_TARGETS_ATOM = Atom.make<ReadonlyArray<ThreadLinkTarget>>(
  Object.freeze([]),
).pipe(Atom.withLabel("web-thread-link-targets:empty"));
const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("web-thread-shell:empty"),
);
const EMPTY_THREAD_PROJECTION_ATOM = Atom.make<EnvironmentThread | null>(null).pipe(
  Atom.withLabel("web-thread-projection:empty"),
);
const EMPTY_THREAD_STATUS_ATOM = Atom.make<EnvironmentThreadStatus>("empty").pipe(
  Atom.withLabel("web-thread-status:empty"),
);
const EMPTY_THREAD_ERROR_ATOM = Atom.make<string | null>(null).pipe(
  Atom.withLabel("web-thread-error:empty"),
);
const EMPTY_VISIBLE_TURN_ITEMS_ATOM = Atom.make(EMPTY_VISIBLE_TURN_ITEMS).pipe(
  Atom.withLabel("web-thread-visible-turn-items:empty"),
);
const EMPTY_THREAD_HISTORY_ATOM = Atom.make<ThreadHistoryMeta>(EMPTY_THREAD_HISTORY_META).pipe(
  Atom.withLabel("web-thread-history:empty"),
);

const activeEnvironmentIdAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-active-environment-id"),
);

export function useActiveEnvironmentId(): EnvironmentId | null {
  return useAtomValue(activeEnvironmentIdAtom);
}

export function setActiveEnvironmentId(environmentId: EnvironmentId | null): void {
  appAtomRegistry.set(activeEnvironmentIdAtom, environmentId);
}

export function useThreadRefs(): ReadonlyArray<ScopedThreadRef> {
  return useAtomValue(environmentThreadShells.threadRefsAtom);
}

export function useEnvironmentThreadRefs(
  environmentId: EnvironmentId | null,
): ReadonlyArray<ScopedThreadRef> {
  return useAtomValue(
    environmentId === null
      ? EMPTY_THREAD_REFS_ATOM
      : environmentThreadShells.environmentThreadRefsAtom(environmentId),
  );
}

export function useProjects(): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(environmentProjects.projectsAtom);
}

export function useServerConfigs(): ReadonlyMap<EnvironmentId, ServerConfig>;
export function useServerConfigs(
  options: WithoutProviders,
): ReadonlyMap<EnvironmentId, ServerConfigFacts>;
export function useServerConfigs(
  options?: WithoutProviders,
): ReadonlyMap<EnvironmentId, ServerConfig | ServerConfigFacts> {
  const source: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig | ServerConfigFacts>> =
    options === undefined ? environmentServerConfigsAtom : environmentFacts.configFactsByIdAtom;
  return useAtomValue(source);
}

/** Every thread shell. Pass `enabled: false` to read a stable empty list and
    skip re-rendering on each shell update while the caller does not need them. */
export function useThreadShells(enabled = true): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(
    enabled ? environmentThreadShells.threadShellsAtom : EMPTY_THREAD_SHELLS_ATOM,
  );
}

/** Every thread for ancestry walks; a streamed status or activity update leaves it as it was. */
export function useThreadLineageShells(): ReadonlyArray<ThreadLineageShell> {
  return useAtomValue(environmentThreadShells.threadLineageShellsAtom);
}

export function useAllEnvironmentShellsBootstrapped(): boolean {
  return useAtomValue(allEnvironmentShellsBootstrappedAtom);
}

const NO_SHELL_LIVE_ATOM = Atom.make(false).pipe(Atom.withLabel("web-environment-shell-live:none"));
const environmentShellLiveAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(environmentShell.stateValueAtom(environmentId), (shell) => shell.status === "live").pipe(
    Atom.withLabel(`web-environment-shell-live:${environmentId}`),
  ),
);

/** The machine's project list is synchronized since it last connected. */
export function useEnvironmentShellLive(environmentId: string | null): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_SHELL_LIVE_ATOM
      : environmentShellLiveAtom(EnvironmentId.make(environmentId)),
  );
}

/** Reads the same outside React. */
export function readEnvironmentShellLive(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(environmentShellLiveAtom(environmentId));
}

/** Resolves true once the machine's list is synchronized, false when it is not in time. */
export function waitForEnvironmentShellLive(
  environmentId: EnvironmentId,
  timeoutMs: number,
): Promise<boolean> {
  return waitForAtomValue({
    registry: appAtomRegistry,
    atom: environmentShellLiveAtom(environmentId),
    predicate: (live) => live,
    timeoutMs,
  });
}

const environmentShellLoadedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(environmentShell.stateValueAtom(environmentId), (shell) =>
    Option.isSome(shell.snapshot),
  ).pipe(Atom.withLabel(`web-environment-shell-loaded:${environmentId}`)),
);

/** The machine has sent its chats and projects, live or as they were last known. */
export function useEnvironmentShellLoaded(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null ? NO_SHELL_LIVE_ATOM : environmentShellLoadedAtom(environmentId),
  );
}

/** What each enabled machine has sent of its chats and projects. */
export function useEnvironmentShellReports(): ReadonlyMap<string, EnvironmentShellReport> {
  return useAtomValue(environmentShellReportsAtom);
}

export function useAllEnvironmentProjectSnapshotsReady(): boolean {
  return useAtomValue(allEnvironmentProjectSnapshotsReadyAtom);
}

export function useThreadShellsForProjectRefs(
  refs: ReadonlyArray<ScopedProjectRef>,
): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(environmentThreadShells.threadShellsForProjectRefsAtom(refs));
}

/** A host's threads as links resolve them: a status change or a resend leaves the list as it was. */
export function useThreadLinkTargets(
  environmentId: EnvironmentId | null,
): ReadonlyArray<ThreadLinkTarget> {
  return useAtomValue(
    environmentId === null
      ? EMPTY_THREAD_LINK_TARGETS_ATOM
      : environmentThreadShells.environmentThreadLinkTargetsAtom(environmentId),
  );
}

export function useProject(ref: ScopedProjectRef | null): EnvironmentProject | null {
  return useAtomValue(ref === null ? EMPTY_PROJECT_ATOM : environmentProjects.projectAtom(ref));
}

export function useThreadShell(ref: ScopedThreadRef | null): EnvironmentThreadShell | null {
  const selected = useContext(SelectedThreadShell);
  const live = useAtomValue(
    ref === null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.threadShellAtom(ref),
  );
  return resolveSelectedThreadShell(ref, live, selected);
}

export function useThreadProjection(ref: ScopedThreadRef | null): EnvironmentThread | null {
  const thread = useAtomValueWhileShown(
    ref === null ? EMPTY_THREAD_PROJECTION_ATOM : environmentThreadDetails.threadAtom(ref),
    null,
  );
  useProjectionReader(
    thread === null
      ? null
      : threadKey({ environmentId: thread.environmentId, threadId: thread.projection.thread.id }),
  );
  return thread;
}

/**
 * One part of a thread's details. A running agent changes the thread with every step; a
 * reader of one part renders again only when that part did. `select` and `same` are defined
 * outside the component.
 */
export function useThreadPart<A>(
  ref: ScopedThreadRef | null,
  select: (thread: EnvironmentThread | null) => A,
  same: (kept: A, next: A) => boolean = Object.is,
): A {
  const threadAtom =
    ref === null ? EMPTY_THREAD_PROJECTION_ATOM : environmentThreadDetails.threadAtom(ref);
  const partAtom = useMemo(
    () => Atom.map(threadAtom, select).pipe(Atom.withEquality(same), Atom.setIdleTTL(0)),
    [threadAtom, select, same],
  );
  useProjectionReader(ref === null ? null : threadKey(ref));
  return useAtomValueWhileShown(partAtom, select(null));
}

export function useThreadStatus(ref: ScopedThreadRef | null): EnvironmentThreadStatus {
  return useAtomValueWhileShown(
    ref === null ? EMPTY_THREAD_STATUS_ATOM : environmentThreadDetails.statusAtom(ref),
    "empty",
  );
}

/** The thread's last synchronization error, or `null` while it syncs normally. */
export function useThreadError(ref: ScopedThreadRef | null): string | null {
  return useAtomValueWhileShown(
    ref === null ? EMPTY_THREAD_ERROR_ATOM : environmentThreadDetails.errorAtom(ref),
    null,
  );
}

export function useThreadHistory(ref: ScopedThreadRef | null): ThreadHistoryMeta {
  return useAtomValueWhileShown(
    ref === null ? EMPTY_THREAD_HISTORY_ATOM : environmentThreadDetails.historyAtom(ref),
    EMPTY_THREAD_HISTORY_META,
  );
}

export function resolveThreadDetailRef(
  ref: ScopedThreadRef | null,
  options: {
    shellExists: boolean;
    waitForShell: boolean;
  },
): ScopedThreadRef | null {
  return ref !== null && (!options.waitForShell || options.shellExists) ? ref : null;
}

export function useThreadVisibleTurnItems(
  ref: ScopedThreadRef | null,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  return useAtomValueWhileShown(
    ref === null
      ? EMPTY_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.visibleTurnItemsAtom(ref),
    EMPTY_VISIBLE_TURN_ITEMS,
  );
}

export function readProject(ref: ScopedProjectRef): EnvironmentProject | null {
  return appAtomRegistry.get(environmentProjects.projectAtom(ref));
}

export function readProjects(): ReadonlyArray<EnvironmentProject> {
  return appAtomRegistry.get(environmentProjects.projectsAtom);
}

/** Resolves when the project event reaches the live client store. */
export function waitForProject(
  ref: ScopedProjectRef,
  timeoutMs = 10_000,
): Promise<EnvironmentProject> {
  const current = readProject(ref);
  if (current !== null) return Promise.resolve(current);

  return new Promise((resolve, reject) => {
    let unsubscribe: (() => void) | null = null;
    const timeout = setTimeout(() => {
      unsubscribe?.();
      reject(new Error("The project did not appear in the desktop app."));
    }, timeoutMs);
    const finish = (project: EnvironmentProject | null) => {
      if (project === null) return;
      clearTimeout(timeout);
      unsubscribe?.();
      resolve(project);
    };
    unsubscribe = appAtomRegistry.subscribe(environmentProjects.projectAtom(ref), finish);
    finish(readProject(ref));
  });
}

export function readThreadShell(ref: ScopedThreadRef): EnvironmentThreadShell | null {
  return appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
}

export function waitForThreadShell(
  ref: ScopedThreadRef,
  timeoutMs = 5_000,
  signal?: AbortSignal,
): Promise<boolean> {
  return waitForAtomValue({
    registry: appAtomRegistry,
    atom: environmentThreadShells.threadShellAtom(ref),
    predicate: (thread) => thread !== null,
    timeoutMs,
    signal,
  });
}

/**
 * What a project move did, read from what landed: the source thread now in the target
 * project (kept in place) or the new thread (restarted). When `minSequence` is provided,
 * also settles as soon as the host snapshot reaches that sequence. Null when neither
 * shows in time or the wait is aborted.
 */
export function waitForThreadMoveOutcome(input: {
  readonly source: ScopedThreadRef;
  readonly moved: ScopedThreadRef;
  readonly projectId: string;
  readonly minSequence?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<"kept" | "restarted" | null> {
  const readCurrent = (): "kept" | "restarted" | null => {
    if (readThreadShell(input.moved) !== null) return "restarted";
    const source = readThreadShell(input.source);
    if (source !== null && source.projectId === input.projectId) return "kept";
    return null;
  };
  const immediate = readCurrent();
  if (immediate !== null) return Promise.resolve(immediate);
  if (input.signal?.aborted) return Promise.resolve(null);

  const timeoutMs = input.timeoutMs ?? 5_000;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  input.signal?.addEventListener("abort", forwardAbort, { once: true });

  const waits: Array<Promise<"kept" | "restarted" | null>> = [
    waitForAtomValue({
      registry: appAtomRegistry,
      atom: environmentThreadShells.threadShellAtom(input.source),
      predicate: (thread) => thread !== null && thread.projectId === input.projectId,
      timeoutMs,
      signal: controller.signal,
    }).then((ok) => (ok ? ("kept" as const) : null)),
    waitForThreadShell(input.moved, timeoutMs, controller.signal).then((ok) =>
      ok ? ("restarted" as const) : null,
    ),
  ];

  if (input.minSequence !== undefined) {
    const minSequence = input.minSequence;
    waits.push(
      waitForAtomValue({
        registry: appAtomRegistry,
        atom: environmentSnapshotAtom(input.source.environmentId),
        predicate: (snapshot) => snapshot !== null && snapshot.snapshotSequence >= minSequence,
        timeoutMs,
        signal: controller.signal,
      }).then((ok) => (ok ? readCurrent() : null)),
    );
  }

  return new Promise((resolve) => {
    let settled = false;
    let pending = waits.length;
    const finish = (value: "kept" | "restarted" | null) => {
      if (settled) return;
      settled = true;
      input.signal?.removeEventListener("abort", forwardAbort);
      controller.abort();
      resolve(value);
    };
    for (const wait of waits) {
      void wait.then((value) => {
        pending -= 1;
        if (value !== null || pending === 0) {
          finish(value ?? readCurrent());
        }
      });
    }
  });
}

/** Whether the environment hosts preview tabs in its own browser (`runtime: "server"`),
    so clients without Electron can still use the Browser panel. */
export function useEnvironmentSupportsServerBrowser(environmentId: EnvironmentId | null): boolean {
  const configs = useServerConfigs();
  return (
    environmentId !== null &&
    configs.get(environmentId)?.environment.capabilities.serverBrowser === true
  );
}

export function readEnvironmentSupportsServerBrowser(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .serverBrowser === true
  );
}

/** Whether the environment's server accepts thread.move-to-chats and a thread's `listing`. */
export function readEnvironmentSupportsMoveToChats(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadMoveToChats === true
  );
}

/** The folder that holds the machine's chats without a project, when its server says. */
export function readScratchWorkspaceRoot(environmentId: EnvironmentId): string | null {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.scratchWorkspaceRoot ??
    null
  );
}

/** Whether the environment's server accepts thread.move-to-project. */
export function readEnvironmentSupportsProjectMove(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadProjectMove === true
  );
}

export function readEnvironmentSupportsTitleRegeneration(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadTitleRegeneration === true
  );
}

/** Whether the environment's server understands thread.pin/unpin.
    Same version-skew contract as settlement. */
export function readEnvironmentSupportsPinning(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadPinning === true
  );
}

/** Whether the environment's server understands thread.pin.reorder (and
    orderKey on thread.pin). Same version-skew contract as settlement. */
export function readEnvironmentSupportsPinReorder(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadPinReorder === true
  );
}

/** Whether the environment's server understands thread.auto-settle.set.
    Same version-skew contract as settlement. */
export function readEnvironmentSupportsAutoSettleOptOut(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadAutoSettleOptOut === true
  );
}

export function readEnvironmentSupportsActiveReorder(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadActiveReorder === true
  );
}

/** Whether the environment's server understands thread.settle/unsettle.
    False for pre-settlement servers (capability defaults false on decode),
    so clients under version skew fall back instead of erroring. */
export function readEnvironmentSupportsSettlement(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadSettlement === true
  );
}

/** Whether the environment's server understands thread.snooze/unsnooze.
    Same version-skew contract as settlement. */
export function readEnvironmentSupportsSnooze(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadSnooze === true
  );
}

/** Whether the environment's server understands thread.visit/mark-unread and
    projects lastVisitedAt on thread shells. Same version-skew contract as
    settlement: against older servers, clients keep the browser-local visited
    state instead. */
export function readEnvironmentSupportsVisitedTracking(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadVisitedTracking === true
  );
}

export function readEnvironmentThreadRefs(
  environmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  return appAtomRegistry.get(environmentThreadShells.environmentThreadRefsAtom(environmentId));
}

export function readThreadShells(): ReadonlyArray<EnvironmentThreadShell> {
  return appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
}
