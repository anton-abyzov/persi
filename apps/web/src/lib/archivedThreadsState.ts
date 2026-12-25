import { useAtomValue } from "@effect/atom-react";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "@specweave-studio/client-runtime/state/threads";
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@specweave-studio/client-runtime/state/shell";
import type {
  EnvironmentId,
  OrchestrationV2ArchivedShellSnapshot,
} from "@specweave-studio/contracts";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useMemo } from "react";

import { orchestrationEnvironment } from "../state/orchestration";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { waitForAtomValue } from "../state/waitForAtomValue";

const presentedArchivedSnapshots = new WeakMap<
  OrchestrationV2ArchivedShellSnapshot,
  ReadonlyArray<EnvironmentThreadShell>
>();

/** Share one presented shell list per archived snapshot across mounted project views. */
export function presentArchivedSnapshot(
  environmentId: EnvironmentId,
  snapshot: OrchestrationV2ArchivedShellSnapshot,
): ReadonlyArray<EnvironmentThreadShell> {
  const cached = presentedArchivedSnapshots.get(snapshot);
  if (cached !== undefined) return cached;
  const presented = snapshot.threads.map((thread) => presentThreadShell(environmentId, thread));
  presentedArchivedSnapshots.set(snapshot, presented);
  return presented;
}

function archivedSnapshotAtom(environmentId: EnvironmentId) {
  return orchestrationEnvironment.archivedShellSnapshot({
    environmentId,
    input: { compact: true },
  });
}

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  labelPrefix: "web:archived-thread-snapshots",
});

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
}

/** Asks the machine for its archived threads now; null when it fails or does not answer in time. */
export async function readArchivedThreads(
  environmentId: EnvironmentId,
  timeoutMs: number,
): Promise<OrchestrationV2ArchivedShellSnapshot["threads"] | null> {
  const atom = archivedSnapshotAtom(environmentId);
  const release = appAtomRegistry.mount(atom);
  try {
    // An answer kept from before could miss a thread archived since.
    const askedAt = Date.now();
    appAtomRegistry.refresh(atom);
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom,
      predicate: (result) =>
        !result.waiting &&
        (AsyncResult.isFailure(result) ||
          (AsyncResult.isSuccess(result) && result.timestamp >= askedAt)),
      timeoutMs,
    });
    const result = appAtomRegistry.get(atom);
    return AsyncResult.isSuccess(result) && !result.waiting && result.timestamp >= askedAt
      ? result.value.threads
      : null;
  } finally {
    release();
  }
}

export function useArchivedThreadSnapshots(environmentIds: ReadonlyArray<EnvironmentId>): {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly failedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const environmentKey = useMemo(
    () => makeArchivedThreadsEnvironmentKey(environmentIds),
    [environmentIds],
  );
  const result = useAtomValue(archivedSnapshotsAtom(environmentKey));
  const refresh = useCallback(() => {
    for (const environmentId of environmentIds) {
      appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
    }
  }, [environmentIds]);

  return {
    ...result,
    refresh,
  };
}
