import { useMemo, useSyncExternalStore } from "react";

export interface PendingMachineHandoff {
  readonly operationId: string;
  readonly targetKey: string;
  /** A transfer asked the source to publish; the source may be fenced to this operation. */
  readonly publishing?: true;
}

/** Only a retry pointer is kept in the browser; context stays on the machines. */
export const machineHandoffStorageKey = (environmentId: string, projectId: string) =>
  `studio:machine-handoff:v1:${JSON.stringify([environmentId, projectId])}`;

export function parsePendingMachineHandoff(value: string | null): PendingMachineHandoff | null {
  if (!value) return null;
  try {
    const candidate: unknown = JSON.parse(value);
    if (typeof candidate !== "object" || candidate === null) return null;
    const { operationId, targetKey, publishing } = candidate as Record<string, unknown>;
    return typeof operationId === "string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(operationId) &&
      typeof targetKey === "string" &&
      targetKey.length > 0 &&
      targetKey.length <= 1024
      ? { operationId, targetKey, ...(publishing === true ? { publishing } : {}) }
      : null;
  } catch {
    return null;
  }
}

const POINTER_CHANGED = "studio:machine_handoff_pointer";

/** Stores the pointer, or forgets it with null, and tells whoever shows it. Throws when storage does. */
export function storePendingMachineHandoff(
  storageKey: string,
  pending: PendingMachineHandoff | null,
): void {
  if (pending === null) localStorage.removeItem(storageKey);
  else localStorage.setItem(storageKey, JSON.stringify(pending));
  window.dispatchEvent(new Event(POINTER_CHANGED));
}

function followPointers(changed: () => void) {
  window.addEventListener(POINTER_CHANGED, changed);
  // Another window of the app.
  window.addEventListener("storage", changed);
  return () => {
    window.removeEventListener(POINTER_CHANGED, changed);
    window.removeEventListener("storage", changed);
  };
}

function readPointer(storageKey: string): string | null {
  try {
    return localStorage.getItem(storageKey);
  } catch {
    // Server ownership remains an independent recovery source.
    return null;
  }
}

/** The pointers under these keys, in their order, as they change. */
export function usePendingMachineHandoffs(
  storageKeys: readonly string[],
): readonly (PendingMachineHandoff | null)[] {
  // One text, so that an unchanged read counts as the same value.
  const stored = useSyncExternalStore(followPointers, () =>
    JSON.stringify(storageKeys.map(readPointer)),
  );
  return useMemo(
    () => (JSON.parse(stored) as (string | null)[]).map(parsePendingMachineHandoff),
    [stored],
  );
}
