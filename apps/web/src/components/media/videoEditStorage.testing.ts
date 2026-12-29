import { filesOf, type VideoEdit, type VideoEditStorage } from "./videoEdits";

/** A disk for tests. Records are copied in and out, as a database does. */
export function memoryVideoEditStorage() {
  const edits = new Map<string, string>();
  const files = new Map<string, Blob>();
  const all = () => [...edits.values()].map((text) => JSON.parse(text) as VideoEdit);
  const storage: VideoEditStorage = {
    change: async (run) => {
      await Promise.resolve();
      const { put = [], remove = [] } = run(all());
      for (const id of remove) edits.delete(id);
      for (const edit of put) edits.set(edit.id, JSON.stringify(edit));
      const named = new Set(all().flatMap(filesOf));
      for (const id of files.keys()) if (!named.has(id)) files.delete(id);
    },
    putFile: async (id, file) => void files.set(id, file),
    getFile: async (id) => files.get(id),
  };
  return { storage, files, edits: all };
}
