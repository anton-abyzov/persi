/**
 * Video edits kept on this device: notes, prompts, added cuts, the insert and
 * the last export. Every change is written as it is made, with strict
 * durability, so an edit outlives Close, Quit, an app update and the thread it
 * was made in. Nothing here is removed unless the user deletes the edit.
 */
import { create } from "zustand";
import { accountScopedName } from "~/connection/accountNamespace";
import { randomUUID } from "~/lib/utils";
import type { ExpandedImageItem } from "../chat/ExpandedImagePreview";

export interface SavedNote {
  readonly id: string;
  readonly time: number;
  readonly text: string;
}
export interface SavedCut {
  readonly id: string;
  readonly name: string;
  /** The stored video, or null for a source that is only linked. */
  readonly file: string | null;
  readonly duration: number;
  readonly size: string;
  readonly prompt: string;
  readonly notes: ReadonlyArray<SavedNote>;
}
export interface VideoEditContent {
  readonly item: ExpandedImageItem;
  /** Empty while it is still the suggested brief. */
  readonly brief: string;
  readonly cuts: ReadonlyArray<SavedCut>;
  /** Comments still being typed, by cut. */
  readonly drafts: Readonly<Record<string, string>>;
  readonly insert: { readonly cut: SavedCut; readonly at: number; readonly owner: string } | null;
  readonly output: string | null;
  readonly selected: string;
  readonly time: number;
}
export interface VideoEdit extends VideoEditContent {
  readonly id: string;
  /** The video it edits; edits of the same one are brought together. */
  readonly source: string;
  /** The editor that wrote it last. Another editor's copy is never overwritten. */
  readonly writer: string;
  /** Still true after a restart when the app went away around an open editor. */
  readonly open: boolean;
  readonly updatedAt: number;
}

export interface VideoEditStorage {
  /** Reads every edit and applies the change in one step. */
  change: (
    run: (edits: ReadonlyArray<VideoEdit>) => {
      readonly put?: ReadonlyArray<VideoEdit>;
      readonly remove?: ReadonlyArray<string>;
    },
  ) => Promise<void>;
  readonly putFile: (id: string, file: Blob) => Promise<void>;
  readonly getFile: (id: string) => Promise<Blob | undefined>;
}

const cutsOf = (edit: VideoEditContent) =>
  edit.insert ? [...edit.cuts, edit.insert.cut] : edit.cuts;
export const filesOf = (edit: VideoEditContent): string[] =>
  [...cutsOf(edit).map((cut) => cut.file), edit.output].filter((id) => id !== null);

function createIndexedDbStorage(factory: IDBFactory): VideoEditStorage {
  let opened: Promise<IDBDatabase> | null = null;
  const open = () =>
    (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const opening = factory.open(accountScopedName("persi-video-edits"), 1);
      opening.onupgradeneeded = () => {
        opening.result.createObjectStore("edits", { keyPath: "id" });
        opening.result.createObjectStore("files");
      };
      opening.onsuccess = () => {
        opening.result.onclose = () => (opened = null);
        resolve(opening.result);
      };
      opening.onerror = () => {
        opened = null;
        reject(opening.error);
      };
    }));
  const transact = async <T>(
    stores: string[],
    mode: IDBTransactionMode,
    run: (transaction: IDBTransaction, done: (value: T) => void) => void,
  ) => {
    const database = await open();
    return new Promise<T | undefined>((resolve, reject) => {
      const transaction = database.transaction(stores, mode, { durability: "strict" });
      let result: T | undefined;
      // Resolve on commit, not on the request, so the write is on disk.
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error("Video edit not saved"));
      run(transaction, (value) => (result = value));
    });
  };
  return {
    change: async (run) => {
      await transact<void>(["edits", "files"], "readwrite", (transaction) => {
        const edits = transaction.objectStore("edits");
        const files = transaction.objectStore("files");
        const all = edits.getAll() as IDBRequest<VideoEdit[]>;
        all.onsuccess = () => {
          const { put = [], remove = [] } = run(all.result);
          for (const id of remove) edits.delete(id);
          for (const edit of put) edits.put(edit);
          // An edit is written before its files, so an unnamed file has no owner.
          const kept = new Map(all.result.map((edit) => [edit.id, edit]));
          for (const id of remove) kept.delete(id);
          for (const edit of put) kept.set(edit.id, edit);
          const named = new Set([...kept.values()].flatMap(filesOf));
          const keys = files.getAllKeys();
          keys.onsuccess = () => {
            for (const key of keys.result) if (!named.has(String(key))) files.delete(key);
          };
        };
      });
    },
    putFile: async (id, file) => {
      await transact<void>(["files"], "readwrite", (transaction) => {
        transaction.objectStore("files").put(file, id);
      });
    },
    getFile: (id) =>
      transact<Blob>(["files"], "readonly", (transaction, done) => {
        const found = transaction.objectStore("files").get(id) as IDBRequest<Blob | undefined>;
        found.onsuccess = () => found.result && done(found.result);
      }),
  };
}

let storage: VideoEditStorage | null | undefined;
function currentStorage(): VideoEditStorage | null {
  if (storage === undefined)
    storage = typeof indexedDB === "undefined" ? null : createIndexedDbStorage(indexedDB);
  return storage;
}
/** Tests put their own storage here; `undefined` returns to the browser's. */
export function setVideoEditStorage(next: VideoEditStorage | null | undefined) {
  storage = next;
}
export const canKeepVideoEdits = () => currentStorage() !== null;

/** What names the video itself. A signed asset URL changes; what it was made for does not. */
export function videoEditSource(item: ExpandedImageItem): string {
  const asset = item.actionsSource?.asset;
  if (asset) return JSON.stringify([asset.environmentId, asset.resource]);
  return item.originalUrl ?? item.src?.split("#")[0] ?? item.name;
}

/** The item without its callbacks and without links that will have expired. */
export function portableVideoItem(item: ExpandedImageItem): ExpandedImageItem {
  const { asset, reference } = item.actionsSource ?? {};
  const src = asset || item.src?.startsWith("blob:") ? null : item.src;
  return JSON.parse(
    JSON.stringify({
      name: item.name,
      type: "video",
      autoPlay: false,
      src,
      originalUrl: item.originalUrl,
      srcFragment: item.srcFragment,
      actionsSource: { kind: "video", name: item.name, src, asset, reference },
    }),
  ) as ExpandedImageItem;
}

function joinText(older: string, newer: string, between: string) {
  if (!older || newer.includes(older)) return newer;
  if (!newer || older.includes(newer)) return older;
  return older + between + newer;
}

/**
 * Two edits of one video become one that holds everything in both. The newer
 * one keeps its choices; a second insert or export stays as a cut of its own.
 */
export function mergeVideoEdits(older: VideoEdit, newer: VideoEdit): VideoEdit {
  const cuts = [...newer.cuts];
  const add = (cut: SavedCut) => {
    const at = cuts.findIndex(
      (kept) => kept.id === cut.id || (cut.file !== null && kept.file === cut.file),
    );
    if (at < 0) {
      cuts.push(cut);
      return;
    }
    const kept = cuts[at]!;
    const known = new Set(kept.notes.map((note) => note.id));
    cuts[at] = {
      ...kept,
      file: kept.file ?? cut.file,
      prompt: joinText(cut.prompt, kept.prompt, "\n"),
      notes: [...kept.notes, ...cut.notes.filter((note) => !known.has(note.id))].sort(
        (a, b) => a.time - b.time,
      ),
    };
  };
  older.cuts.forEach(add);
  const drafts: Record<string, string> = { ...newer.drafts };
  for (const [cut, text] of Object.entries(older.drafts))
    drafts[cut] = joinText(text, drafts[cut] ?? "", " · ");
  if (older.insert && newer.insert && older.insert.cut.file !== newer.insert.cut.file)
    add(older.insert.cut);
  if (older.output && newer.output && older.output !== newer.output)
    add({
      id: older.output,
      name: "Earlier export.webm",
      file: older.output,
      duration: 0,
      size: "",
      prompt: "",
      notes: [],
    });
  return {
    ...newer,
    cuts,
    drafts,
    brief: joinText(older.brief, newer.brief, "\n"),
    insert: newer.insert ?? older.insert,
    output: newer.output ?? older.output,
  };
}

export type VideoEditState = "empty" | "saving" | "saved" | "partial" | "failed";

/** One open editor's hold on its edit. */
export interface VideoEditHandle {
  readonly restored: VideoEdit | null;
  readonly files: ReadonlyMap<string, Blob>;
  /** Writes the edit as it now is; null when nothing is left to keep. */
  readonly save: (content: VideoEditContent | null, files: ReadonlyMap<string, Blob>) => void;
  /** Waits for the writes under way; false when something could not be kept. */
  readonly settled: () => Promise<boolean>;
  readonly state: () => VideoEditState;
  readonly watch: (listener: (state: VideoEditState) => void) => () => void;
  /** Ends this editor's hold and says which edit stays, if any. */
  readonly close: () => Promise<VideoEdit | null>;
}

const liveWriters = new Set<string>();
const lockName = (writer: string) => "persi:video-edit:" + writer;

/** Marks the editor as running, so another window does not offer to recover it. */
function announce(writer: string) {
  liveWriters.add(writer);
  let release = () => {};
  if (typeof navigator !== "undefined" && navigator.locks)
    void navigator.locks
      .request(lockName(writer), () => new Promise<void>((resolve) => (release = resolve)))
      .catch(() => undefined);
  return () => {
    liveWriters.delete(writer);
    release();
  };
}

/** Opens the edit of a video, bringing together every one saved for it. */
export async function openVideoEdit(source: string, id?: string): Promise<VideoEditHandle> {
  const target = currentStorage();
  const writer = randomUUID();
  let restored: VideoEdit | null = null;
  const files = new Map<string, Blob>();
  if (target) {
    try {
      await target.change((all) => {
        const found = all
          .filter((edit) => edit.id === id || edit.source === source)
          .sort((a, b) => a.updatedAt - b.updatedAt);
        if (!found.length) return {};
        restored = {
          ...found.reduce(mergeVideoEdits),
          writer,
          open: true,
          updatedAt: Date.now(),
        };
        const kept = restored.id;
        return {
          put: [restored],
          remove: found.map((edit) => edit.id).filter((other) => other !== kept),
        };
      });
      if (restored)
        for (const file of filesOf(restored)) {
          const blob = await target.getFile(file).catch(() => undefined);
          if (blob) files.set(file, blob);
        }
    } catch {
      // The editor still works; its state says that nothing is being kept.
      restored = null;
    }
  }
  return createHandle(target, writer, source, restored, files);
}

/** An editor with nowhere to save, as in a browser with storage turned off. */
export const unsavedVideoEdit = () => createHandle(null, randomUUID(), "", null, new Map());

function createHandle(
  target: VideoEditStorage | null,
  writer: string,
  source: string,
  restored: VideoEdit | null,
  files: ReadonlyMap<string, Blob>,
): VideoEditHandle {
  const retire = target ? announce(writer) : () => {};
  let id = restored?.id ?? randomUUID();
  let last: VideoEdit | null = restored;
  let want: { content: VideoEditContent | null; files: ReadonlyMap<string, Blob> } | null = null;
  let open = true;
  let running: Promise<void> | null = null;
  let state: VideoEditState = restored ? "saved" : "empty";
  const stored = new Set(files.keys());
  // A file the disk had no room for is not copied again on every keystroke.
  const refused = new Set<string>();
  const listeners = new Set<(state: VideoEditState) => void>();
  const report = (next: VideoEditState) => {
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener(next);
  };
  const write = async () => {
    while (want) {
      const { content, files: blobs } = want;
      want = null;
      if (!target) {
        report(content ? "failed" : "empty");
        continue;
      }
      if (content) report("saving");
      try {
        await target.change((all) => {
          const found = all.find((edit) => edit.id === id);
          // Another window took this edit over. Keep both; the next open joins them.
          if (found && found.writer !== writer) id = randomUUID();
          last = content ? { ...content, id, source, writer, open, updatedAt: Date.now() } : null;
          return last ? { put: [last] } : { remove: [id] };
        });
        let whole = true;
        for (const file of content ? filesOf(content) : []) {
          const blob = blobs.get(file);
          if (stored.has(file) || !blob) continue;
          if (!refused.has(file)) {
            try {
              await target.putFile(file, blob);
              stored.add(file);
              continue;
            } catch {
              refused.add(file);
            }
          }
          whole = false;
        }
        if (!want) report(content ? (whole ? "saved" : "partial") : "empty");
      } catch {
        if (!want) report("failed");
      }
    }
  };
  const start = () => {
    running ??= write().finally(() => {
      running = null;
      // A save that arrived as the loop ended still gets its turn.
      if (want) start();
    });
    return running;
  };
  const settled = async () => {
    while (running) await running;
    return state === "saved" || state === "empty";
  };
  return {
    restored,
    files,
    save: (content, blobs) => {
      if (!content && !last && !want && !running) return;
      want = { content, files: blobs };
      if (content && target) report("saving");
      void start();
    },
    settled,
    state: () => state,
    watch: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {
      open = false;
      await settled();
      if (target && last) {
        const closing = last;
        await target
          .change((all) =>
            all.some((edit) => edit.id === closing.id && edit.writer === writer)
              ? { put: [{ ...closing, open: false }] }
              : {},
          )
          .catch(() => undefined);
      }
      retire();
      return state === "failed" ? null : last;
    },
  };
}

/** Every saved edit, the latest first. */
export async function savedVideoEdits(): Promise<ReadonlyArray<VideoEdit>> {
  let edits: ReadonlyArray<VideoEdit> = [];
  await currentStorage()
    ?.change((all) => {
      edits = [...all].sort((a, b) => b.updatedAt - a.updatedAt);
      return {};
    })
    .catch(() => undefined);
  return edits;
}

/** Edits whose editor went away without closing: a quit, an update or a crash. */
export async function interruptedVideoEdits(): Promise<ReadonlyArray<VideoEdit>> {
  const open = (await savedVideoEdits()).filter((edit) => edit.open);
  if (!open.length) return open;
  const held =
    typeof navigator !== "undefined" && navigator.locks
      ? ((await navigator.locks.query().catch(() => null))?.held ?? [])
      : [];
  const running = new Set(held.map((lock) => lock.name));
  return open.filter(
    (edit) => !liveWriters.has(edit.writer) && !running.has(lockName(edit.writer)),
  );
}

/** The saved edit to show in the viewer, away from the thread it was made in. */
export const useResumedVideoEdit = create<{
  readonly edit: VideoEdit | null;
  readonly resume: (edit: VideoEdit | null) => void;
}>()((set) => ({ edit: null, resume: (edit) => set({ edit }) }));

/** The open editors, so whatever is about to remove one can save it first. */
const editors = new WeakMap<
  Element,
  { readonly handle: VideoEditHandle; readonly exporting: () => boolean; abandoned: boolean }
>();
export function registerVideoEditor(
  element: Element,
  handle: VideoEditHandle,
  exporting: () => boolean,
) {
  const entry = { handle, exporting, abandoned: false };
  editors.set(element, entry);
  return () => entry.abandoned;
}
/** Why leaving this editor would lose something, or null once all of it is on disk. */
export async function whyVideoEditStays(element: Element): Promise<"unsaved" | "exporting" | null> {
  const editor = editors.get(element);
  if (!editor || !(await editor.handle.settled())) return "unsaved";
  return editor.exporting() ? "exporting" : null;
}
/** Whether the page can go away now without losing a change. */
export function isVideoEditWritten(element: Element): boolean {
  const state = editors.get(element)?.handle.state();
  return state === "saved" || state === "empty";
}
export function abandonVideoEdit(element: Element) {
  const editor = editors.get(element);
  if (editor) editor.abandoned = true;
}
