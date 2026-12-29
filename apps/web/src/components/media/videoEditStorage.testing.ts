import type { VideoEdit } from "./videoEdits";

/**
 * A disk for tests: as much of IndexedDB as the video edits use, so tests run the
 * real storage code. Transactions run in order and undo everything when one fails.
 */
export function fakeVideoEditDisk() {
  const stores = { edits: new Map<string, string>(), files: new Map<string, Blob>() };
  const disk = {
    /** Makes a write to this store fail, as a full disk does. */
    full: null as keyof typeof stores | null,
    /** Runs after each committed transaction, to act between two steps of a save. */
    committed: null as (() => void) | null,
    files: stores.files,
    edits: () => [...stores.edits.values()].map((text) => JSON.parse(text) as VideoEdit),
    factory: null as unknown as IDBFactory,
  };
  let turn = Promise.resolve();
  const transaction = () => {
    const calls: Array<() => void> = [];
    const ask = (run: () => unknown) => {
      const request = { result: undefined as unknown, onsuccess: null as (() => void) | null };
      calls.push(() => {
        request.result = run();
        request.onsuccess?.();
      });
      return request;
    };
    const objectStore = (name: keyof typeof stores) => {
      const store = stores[name] as Map<string, unknown>;
      const write = (key: string, value: unknown) => {
        if (disk.full === name) throw new DOMException("Full", "QuotaExceededError");
        store.set(key, value);
      };
      return {
        getAll: () => ask(disk.edits),
        getAllKeys: () => ask(() => [...store.keys()]),
        get: (key: string) => ask(() => store.get(key)),
        delete: (key: string) => ask(() => store.delete(key)),
        put: (value: Blob | VideoEdit, key?: string) =>
          ask(() =>
            key === undefined
              ? write((value as VideoEdit).id, JSON.stringify(value))
              : write(key, value),
          ),
      };
    };
    const running = {
      objectStore,
      error: null as unknown,
      oncomplete: null as (() => void) | null,
      onabort: null as (() => void) | null,
    };
    turn = turn.then(() => {
      const before = [new Map(stores.edits), new Map(stores.files)] as const;
      try {
        // A request's callback can add more requests while this runs.
        for (const call of calls) call();
      } catch (error) {
        running.error = error;
        stores.edits.clear();
        stores.files.clear();
        before[0].forEach((value, key) => stores.edits.set(key, value));
        before[1].forEach((value, key) => stores.files.set(key, value));
        running.onabort?.();
        return;
      }
      running.oncomplete?.();
      disk.committed?.();
    });
    return running;
  };
  const open = () => {
    const request = { result: { transaction }, onsuccess: null as (() => void) | null };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  };
  disk.factory = { open } as unknown as IDBFactory;
  return disk;
}
