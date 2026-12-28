import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";

import type { AtomCommand } from "./runtime.ts";

interface PendingThreadUpdate {
  readonly threadId: ThreadId;
  readonly apply: (thread: OrchestrationV2ThreadShell) => OrchestrationV2ThreadShell;
  sequence?: number;
}

export interface OptimisticThreadShellState {
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly live: boolean;
}

export interface OptimisticThreadLifecycleOptions {
  /**
   * Combined snapshot and authoritative-live status from one shell state atom so
   * visible snapshots and overlay reconciliation observe single-write transitions
   * atomically from the same source.
   * When omitted, every non-null snapshot from `sourceSnapshotAtom` is treated as live.
   */
  readonly shellStateAtom?: (environmentId: EnvironmentId) => Atom.Atom<OptimisticThreadShellState>;
}

export function createOptimisticThreadLifecycle(
  sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  options?: OptimisticThreadLifecycleOptions,
) {
  const pendingAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<PendingThreadUpdate>>([]).pipe(Atom.keepAlive),
  );
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot =
        options?.shellStateAtom !== undefined
          ? get(options.shellStateAtom(environmentId)).snapshot
          : get(sourceSnapshotAtom(environmentId));
      const pending = get(pendingAtom(environmentId));
      if (snapshot === null || pending.length === 0) return snapshot;
      const byThread = new Map<ThreadId, PendingThreadUpdate[]>();
      for (const update of pending) {
        if (update.sequence !== undefined && update.sequence <= snapshot.snapshotSequence) continue;
        const updates = byThread.get(update.threadId) ?? [];
        updates.push(update);
        byThread.set(update.threadId, updates);
      }
      if (byThread.size === 0) return snapshot;
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          (byThread.get(thread.id) ?? []).reduce(
            (current, update) => update.apply(current),
            thread,
          ),
        ),
      };
    }),
  );

  function wrap<Input extends { readonly threadId: ThreadId }, E>(
    command: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: Input },
      { readonly sequence: number },
      E
    >,
    apply: (
      thread: OrchestrationV2ThreadShell,
      input: Input,
      now: DateTime.Utc,
      accepted: boolean,
    ) => OrchestrationV2ThreadShell,
  ): typeof command {
    return {
      label: command.label,
      run: async (registry, target) => {
        const now = DateTime.nowUnsafe();
        const pending = pendingAtom(target.environmentId);
        const source = sourceSnapshotAtom(target.environmentId);
        const stateAtom = options?.shellStateAtom?.(target.environmentId) ?? null;
        const readState = (): OptimisticThreadShellState =>
          stateAtom === null
            ? { snapshot: registry.get(source), live: true }
            : registry.get(stateAtom);
        const update: PendingThreadUpdate = {
          threadId: target.input.threadId,
          apply: (thread) => apply(thread, target.input, now, update.sequence !== undefined),
        };
        const remove = () =>
          registry.update(pending, (current) => current.filter((item) => item !== update));
        registry.update(pending, (current) => [...current, update]);
        let confirmed = false;
        try {
          const result = await command.run(registry, target);
          if (result._tag === "Success") {
            update.sequence = result.value.sequence;
            registry.update(pending, (current) => [...current]);
            // Keep confirmed updates across transient null reconnect snapshots and older
            // restored cache snapshots (live === false) so stale state does not flash
            // back, while clearing once a snapshot reaches result.value.sequence or an
            // authoritative live snapshot resets below the highest observed live sequence.
            const initial = readState();
            let highestObservedLiveSequence: number | null = initial.live
              ? (initial.snapshot?.snapshotSequence ?? null)
              : null;
            let settled = false;
            let unsubscribe: (() => void) | null = null;
            const cleanup = () => {
              if (settled) return;
              settled = true;
              remove();
              unsubscribe?.();
            };
            const reconcile = () => {
              if (settled) return;
              const { snapshot, live } = readState();
              if (snapshot === null) return;
              if (snapshot.snapshotSequence >= result.value.sequence) {
                cleanup();
                return;
              }
              if (!live) return;
              const sequenceReset =
                highestObservedLiveSequence !== null &&
                snapshot.snapshotSequence < highestObservedLiveSequence;
              if (sequenceReset) {
                cleanup();
                return;
              }
              if (
                highestObservedLiveSequence === null ||
                snapshot.snapshotSequence > highestObservedLiveSequence
              ) {
                highestObservedLiveSequence = snapshot.snapshotSequence;
              }
            };
            unsubscribe =
              stateAtom === null
                ? registry.subscribe(source, reconcile)
                : registry.subscribe(stateAtom, reconcile);
            reconcile();
            confirmed = true;
          }
          return result;
        } finally {
          if (!confirmed) remove();
        }
      },
    };
  }

  return { snapshotAtom, wrap };
}
