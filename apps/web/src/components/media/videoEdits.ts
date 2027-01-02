/**
 * Video edits kept on this device: notes, prompts, added cuts, the insert and
 * the last export. Every change is written as it is made, with strict
 * durability, so an edit outlives Close, Quit, an app update and the thread it
 * was made in. Nothing here is removed unless the user deletes the edit.
 */
import type { ScopedThreadRef } from "@specweave-studio/contracts";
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
  /** Everything that names the video it edits; edits of the same one are brought together. */
  readonly sources: ReadonlyArray<string>;
  /** The editor that wrote it last. Another editor's copy is never overwritten. */
  readonly writer: string;
  /** Still true after a restart when the app went away around an open editor. */
  readonly open: boolean;
  readonly updatedAt: number;
}

interface VideoEditStorage {
  /** Reads without writing, so a full disk still lists what it holds. */
  readonly list: () => Promise<ReadonlyArray<VideoEdit>>;
  /** Reads every edit and which files are stored, and applies the change in one step. */
  readonly change: (
    run: (
      edits: ReadonlyArray<VideoEdit>,
      stored: ReadonlySet<string>,
    ) => {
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
    list: async () =>
      (await transact<VideoEdit[]>(["edits"], "readonly", (transaction, done) => {
        const all = transaction.objectStore("edits").getAll() as IDBRequest<VideoEdit[]>;
        all.onsuccess = () => done(all.result);
      })) ?? [],
    change: async (run) => {
      await transact<void>(["edits", "files"], "readwrite", (transaction) => {
        const edits = transaction.objectStore("edits");
        const files = transaction.objectStore("files");
        const all = edits.getAll() as IDBRequest<VideoEdit[]>;
        const keys = files.getAllKeys();
        keys.onsuccess = () => {
          const stored = new Set(keys.result.map(String));
          const { put = [], remove = [] } = run(all.result, stored);
          for (const id of remove) edits.delete(id);
          for (const edit of put) edits.put(edit);
          // An edit is written before its files, so an unnamed file has no owner.
          const kept = new Map(all.result.map((edit) => [edit.id, edit]));
          for (const id of remove) kept.delete(id);
          for (const edit of put) kept.set(edit.id, edit);
          const named = new Set([...kept.values()].flatMap(filesOf));
          for (const file of stored) if (!named.has(file)) files.delete(file);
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
/** Tests put their own database here; `undefined` returns to the browser's. */
export function setVideoEditDatabase(factory: IDBFactory | undefined) {
  storage = factory && createIndexedDbStorage(factory);
}
export const canKeepVideoEdits = () => currentStorage() !== null;

/** An attachment by its id alone, whatever its address. */
export const attachmentEditKey = (environmentId: string, attachmentId: string) =>
  JSON.stringify([environmentId, "attachment", attachmentId]);

/** Starts a key that two files can share, so it never makes two edits one. */
const UNSENT = "unsent:";

/** Sending gives a file a new id but keeps these, so the edit made before can go with it. */
export const unsentEditKey = (file: { readonly name: string; readonly sizeBytes: number }) =>
  UNSENT + JSON.stringify([file.name, file.sizeBytes]);

/** An unsent video by its place in the draft, by itself and, once uploaded, by that upload. */
export const draftEditKeys = (
  file: { readonly id: string; readonly name: string; readonly sizeBytes: number },
  uploaded?: { readonly environmentId: string; readonly attachmentId: string },
): ReadonlyArray<string> => [
  "draft:" + file.id,
  unsentEditKey(file),
  ...(uploaded ? [attachmentEditKey(uploaded.environmentId, uploaded.attachmentId)] : []),
];

/** What names the video itself. A signed or `blob:` address changes; what it was made for does not. */
export function videoEditSources(item: ExpandedImageItem): ReadonlyArray<string> {
  if (item.editKeys?.length) return item.editKeys;
  const { asset, reference } = item.actionsSource ?? {};
  if (asset)
    return [
      asset.resource._tag === "attachment"
        ? attachmentEditKey(asset.environmentId, asset.resource.attachmentId)
        : JSON.stringify([asset.environmentId, asset.resource]),
      // One file is a different resource in a reply, a linked document and the Library.
      ...(reference?.kind === "file"
        ? [JSON.stringify([asset.environmentId, "file", reference.path])]
        : []),
    ];
  return [item.originalUrl ?? item.src?.split("#")[0] ?? item.name];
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
 * `stored` tells which files are on disk: a real copy wins over a lost one, and
 * a lost one that holds no words does not come back as a cut that cannot play.
 */
function mergeVideoEdits(
  older: VideoEdit,
  newer: VideoEdit,
  stored: ReadonlySet<string>,
): VideoEdit {
  const cuts = [...newer.cuts];
  const renamed = new Map<string, string>();
  const better = (mine: string | null, theirs: string | null) =>
    mine && (stored.has(mine) || !theirs || !stored.has(theirs)) ? mine : theirs;
  const add = (cut: SavedCut) => {
    const at = cuts.findIndex(
      (kept) => kept.id === cut.id || (cut.file !== null && kept.file === cut.file),
    );
    if (at < 0) {
      cuts.push(cut);
      return;
    }
    const kept = cuts[at]!;
    renamed.set(cut.id, kept.id);
    const known = new Set(kept.notes.map((note) => note.id));
    cuts[at] = {
      ...kept,
      file: better(kept.file, cut.file),
      prompt: joinText(cut.prompt, kept.prompt, "\n"),
      notes: [...kept.notes, ...cut.notes.filter((note) => !known.has(note.id))].sort(
        (a, b) => a.time - b.time,
      ),
    };
  };
  older.cuts.forEach(add);
  const nameNow = (cut: string) => renamed.get(cut) ?? cut;
  const drafts: Record<string, string> = { ...newer.drafts };
  for (const [cut, text] of Object.entries(older.drafts))
    drafts[nameNow(cut)] = joinText(text, drafts[nameNow(cut)] ?? "", " · ");
  const inserts = [
    newer.insert,
    older.insert && { ...older.insert, owner: nameNow(older.insert.owner) },
  ].filter((one) => one !== null);
  const insertFile = better(inserts[0]?.cut.file ?? null, inserts[1]?.cut.file ?? null);
  const insert = inserts.find((one) => one.cut.file === insertFile) ?? inserts[0] ?? null;
  for (const { cut } of inserts)
    if (
      cut.file !== insert?.cut.file &&
      (cut.notes.length > 0 || cut.prompt || (cut.file && stored.has(cut.file)))
    )
      add(cut);
  const output = better(newer.output, older.output);
  for (const file of [newer.output, older.output])
    if (file && file !== output && stored.has(file))
      add({
        id: file,
        name: "Earlier export.webm",
        file,
        duration: 0,
        size: "",
        prompt: "",
        notes: [],
      });
  return {
    ...newer,
    sources: [...new Set([...newer.sources, ...older.sources])],
    cuts,
    drafts,
    brief: joinText(older.brief, newer.brief, "\n"),
    insert,
    output,
  };
}

/**
 * `partial`: a video in this window is not on disk, so leaving loses it.
 * `missing`: a video was lost before, and there is nothing here to put back.
 */
export type VideoEditState = "empty" | "saving" | "saved" | "partial" | "missing" | "failed";

/** A copy of the source up to this size keeps an edit whole when its thread's folder goes. */
const SOURCE_COPY_LIMIT = 512 * 1024 * 1024;
interface SourceCopy {
  readonly url: string;
  /** Null when it could not be read or is too large. */
  readonly copy: { readonly file: string; readonly blob: Blob } | null;
}
async function copyOf(url: string, signal: AbortSignal): Promise<SourceCopy> {
  const failed = { url, copy: null };
  try {
    const response = await fetch(url, { signal });
    const size = Number(response.headers.get("content-length") ?? 0);
    if (!response.ok || size > SOURCE_COPY_LIMIT) return failed;
    const blob = await response.blob();
    if (!blob.size || blob.size > SOURCE_COPY_LIMIT) return failed;
    return { url, copy: { file: randomUUID(), blob } };
  } catch {
    return failed;
  }
}

/** One open editor's hold on its edit. */
export interface VideoEditHandle {
  readonly restored: VideoEdit | null;
  readonly sources: ReadonlyArray<string>;
  readonly files: ReadonlyMap<string, Blob>;
  /** Writes the edit as it now is; null when nothing is left to keep. */
  readonly save: (content: VideoEditContent | null, files: ReadonlyMap<string, Blob>) => void;
  /** Waits for the writes under way; false when something could not be kept. */
  readonly settled: () => Promise<boolean>;
  /**
   * Copies the source video. One copy runs at a time, and it goes on after the
   * editor closes: `close` waits for it and puts it in the edit.
   */
  readonly copySource: (url: string) => Promise<SourceCopy>;
  readonly state: () => VideoEditState;
  readonly watch: (listener: (state: VideoEditState) => void) => () => void;
  /** Deletes the edit, unless another window changed it since. */
  readonly remove: () => Promise<"deleted" | "changed" | "failed">;
  /**
   * Ends this editor's hold and says which edit stays, if any. An edit that lost
   * its editor without the user leaving it is offered again at the next start.
   */
  readonly close: (left?: boolean) => Promise<VideoEdit | null>;
}

const liveEditors = new Map<string, ReadonlyArray<string>>();
const lockName = (writer: string) => "persi:video-edit:" + writer;
export const sameVideo = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.some((source) => !source.startsWith(UNSENT) && b.includes(source));
export const isVideoEditOpen = (edit: VideoEdit) =>
  [...liveEditors.values()].some((sources) => sameVideo(sources, edit.sources));

/** Marks the editor as running, so another window does not offer to recover it. */
function announce(writer: string, sources: ReadonlyArray<string>) {
  liveEditors.set(writer, sources);
  let release = () => {};
  if (typeof navigator !== "undefined" && navigator.locks)
    void navigator.locks
      .request(lockName(writer), () => new Promise<void>((resolve) => (release = resolve)))
      .catch(() => undefined);
  return () => {
    liveEditors.delete(writer);
    release();
  };
}

/**
 * Opens the edit of a video, bringing together every one saved for it. A sent
 * video with none of its own takes over the one made before it was sent.
 */
export async function openVideoEdit(
  sources: ReadonlyArray<string>,
  unsentKey?: string,
): Promise<VideoEditHandle> {
  const target = currentStorage();
  const writer = randomUUID();
  const retire = target ? announce(writer, sources) : () => {};
  let restored: VideoEdit | null = null;
  const files = new Map<string, Blob>();
  const join = (all: ReadonlyArray<VideoEdit>, stored?: ReadonlySet<string>) => {
    const byAge = all.toSorted((a, b) => a.updatedAt - b.updatedAt);
    const editsOf = (video: ReadonlyArray<string>) =>
      byAge.filter((edit) => sameVideo(edit.sources, video));
    let found = editsOf(sources);
    const unsent =
      found.length || !unsentKey
        ? undefined
        : byAge.findLast((edit) => edit.sources.includes(unsentKey));
    if (unsent) found = editsOf(unsent.sources);
    if (!found.length) return {};
    const onDisk = stored ?? new Set(found.flatMap(filesOf));
    const joined = found.reduce((older, newer) => mergeVideoEdits(older, newer, onDisk));
    restored = {
      ...joined,
      // Taken over once: the same file sent again starts an edit of its own.
      sources: [...new Set([...joined.sources, ...sources])].filter(
        (key) => !unsent || key !== unsentKey,
      ),
      writer,
      open: true,
      updatedAt: Date.now(),
    };
    return {
      put: [restored],
      remove: found.map((edit) => edit.id).filter((other) => other !== joined.id),
    };
  };
  if (target) {
    try {
      // A full disk refuses the write but can still be read. What this window then
      // saves becomes an edit of its own, and a later open joins them.
      await target.change(join).catch(async () => join(await target.list()));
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
  return createHandle(target, writer, sources, restored, files, retire);
}

/** An editor with nowhere to save, as in a browser with storage turned off. */
export const unsavedVideoEdit = () =>
  createHandle(null, randomUUID(), [], null, new Map(), () => {});

/** A file the disk had no room for is tried again after this long, not on every keystroke. */
const RETRY_FILE_MS = 30_000;

function createHandle(
  target: VideoEditStorage | null,
  writer: string,
  opened: ReadonlyArray<string>,
  restored: VideoEdit | null,
  files: ReadonlyMap<string, Blob>,
  retire: () => void,
): VideoEditHandle {
  const sources = restored?.sources ?? opened;
  let id = restored?.id ?? randomUUID();
  let last: VideoEdit | null = restored;
  let want: { content: VideoEditContent | null; files: ReadonlyMap<string, Blob> } | null = null;
  let open = true;
  let removed = false;
  let running: Promise<void> | null = null;
  let state: VideoEditState = !restored
    ? "empty"
    : filesOf(restored).every((file) => files.has(file))
      ? "saved"
      : "missing";
  let copying: Promise<SourceCopy> | null = null;
  const stop = new AbortController();
  const refused = new Map<string, number>();
  const listeners = new Set<(state: VideoEditState) => void>();
  const report = (next: VideoEditState) => {
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener(next);
  };
  const put = async (
    storage: VideoEditStorage,
    content: VideoEditContent | null,
    blobs: ReadonlyMap<string, Blob>,
  ): Promise<VideoEditState> => {
    // Another window can take the edit over or drop its files between two steps,
    // so what is on disk is read with every write and never remembered.
    for (let round = 0; ; round++) {
      let absent: string[] = [];
      await storage.change((all, stored) => {
        const found = all.find((edit) => edit.id === id);
        // Another window took this edit over. Keep both; the next open joins them.
        if (found && found.writer !== writer) id = randomUUID();
        last = content ? { ...content, id, sources, writer, open, updatedAt: Date.now() } : null;
        absent = content ? filesOf(content).filter((file) => !stored.has(file)) : [];
        return last ? { put: [last] } : { remove: [id] };
      });
      const lost = absent.filter((file) => blobs.has(file));
      const due = lost.filter(
        (file) => Date.now() - (refused.get(file) ?? -Infinity) > RETRY_FILE_MS,
      );
      if (!due.length || round === 3)
        return !content ? "empty" : lost.length ? "partial" : absent.length ? "missing" : "saved";
      for (const file of due)
        await storage.putFile(file, blobs.get(file)!).then(
          () => refused.delete(file),
          () => refused.set(file, Date.now()),
        );
    }
  };
  const write = async () => {
    while (want) {
      const { content, files: blobs } = want;
      want = null;
      if (content && target) report("saving");
      const next = target
        ? await put(target, content, blobs).catch(() => "failed" as const)
        : content
          ? "failed"
          : "empty";
      if (!want) report(next);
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
  const finish = async () => {
    while (running) await running;
  };
  /** Puts a copy that outlived the editor in the edit, while this editor still owns it. */
  const keepCopy = async (storage: VideoEditStorage) => {
    if (!copying || !last || last.cuts[0]?.file) return;
    const { copy } = await copying;
    if (!copy) return;
    const whole = {
      ...last,
      cuts: last.cuts.map((cut, i) => (i ? cut : { ...cut, file: copy.file })),
    };
    let mine = false;
    await storage.change((all) => {
      mine = all.some((edit) => edit.id === whole.id && edit.writer === writer);
      return mine ? { put: [whole] } : {};
    });
    if (!mine) return;
    last = whole;
    await storage.putFile(copy.file, copy.blob).catch(() => report("partial"));
  };
  return {
    restored,
    sources,
    files,
    copySource: (url) => {
      const running = copying ?? copyOf(url, stop.signal);
      copying = running;
      void running.then(({ copy }) => {
        if (!copy && copying === running) copying = null;
      });
      return running;
    },
    save: (content, blobs) => {
      if (removed || (!content && !last && !want && !running)) return;
      want = { content, files: blobs };
      if (content && target) report("saving");
      void start();
    },
    settled: async () => {
      await finish();
      return isKept(state);
    },
    state: () => state,
    watch: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    remove: async () => {
      await finish();
      let changed = false;
      try {
        await target?.change((all) => {
          // Another window's changes can be in this edit or in one of its own.
          changed = all.some((edit) => edit.writer !== writer && sameVideo(edit.sources, sources));
          return changed ? {} : { remove: [id] };
        });
      } catch {
        return "failed";
      }
      if (changed) return "changed";
      removed = true;
      last = null;
      stop.abort();
      report("empty");
      return "deleted";
    },
    close: async (left = true) => {
      open = !left;
      await finish();
      if (target && last && state !== "failed") await keepCopy(target).catch(() => undefined);
      stop.abort();
      if (target && last) {
        const closing = last;
        let gone = false;
        await target
          .change((all) => {
            gone = !all.some((edit) => sameVideo(edit.sources, sources));
            return all.some((edit) => edit.id === closing.id && edit.writer === writer)
              ? { put: [{ ...closing, open }] }
              : {};
          })
          .catch(() => undefined);
        // Another window deleted it, so there is nothing to come back to.
        if (gone && state !== "failed") last = null;
      }
      retire();
      return state === "failed" ? null : last;
    },
  };
}
/** Whether leaving now loses nothing this window still holds. */
const isKept = (state: VideoEditState) =>
  state === "saved" || state === "empty" || state === "missing";

/** Every saved edit, the latest first. */
export async function savedVideoEdits(): Promise<ReadonlyArray<VideoEdit>> {
  const edits =
    (await currentStorage()
      ?.list()
      .catch(() => [])) ?? [];
  return edits.toSorted((a, b) => b.updatedAt - a.updatedAt);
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
    (edit) => !liveEditors.has(edit.writer) && !running.has(lockName(edit.writer)),
  );
}

/** A video to edit, picked where it was shown. */
export interface PickedVideo {
  readonly item: ExpandedImageItem;
  /** Shown beside the editor. */
  readonly threadRef: ScopedThreadRef | null;
  /** Where it was shown when no thread names it. */
  readonly origin?: string | undefined;
}

let fileUrl: string | null = null;
/** An unsent file's address while it is edited: the preview it was picked in revokes its own. */
function addressFile(file: Blob | undefined): string | null {
  if (fileUrl !== null) URL.revokeObjectURL(fileUrl);
  fileUrl = file ? URL.createObjectURL(file) : null;
  return fileUrl;
}

/** What the shell shows in its editor: a saved edit, away from its thread, or a picked video. */
export const useResumedVideoEdit = create<{
  readonly edit: VideoEdit | null;
  readonly picked: PickedVideo | null;
  /** Counts the times one was opened, so Resume works again on the edit in view. */
  readonly visit: number;
  readonly resume: (edit: VideoEdit | null) => void;
  readonly pick: (video: PickedVideo) => void;
}>()((set) => ({
  edit: null,
  picked: null,
  visit: 0,
  resume: (edit) => {
    addressFile(undefined);
    set((state) => ({ edit, picked: null, visit: state.visit + 1 }));
  },
  pick: (video) => {
    const src = addressFile(video.item.file);
    const picked = src === null ? video : { ...video, item: { ...video.item, src } };
    set((state) => ({ edit: null, picked, visit: state.visit + 1 }));
  },
}));

interface OpenEditor {
  readonly handle: VideoEditHandle;
  readonly exporting: () => boolean;
  /** The user chose to leave it. Without this it was taken away. */
  left: boolean;
  /** The user was told that something is not saved, and left. */
  abandoned: boolean;
}
/** The open editors, so whatever is about to remove one can save it first. */
const editors = new WeakMap<Element, OpenEditor>();
export function registerVideoEditor(
  element: Element,
  handle: VideoEditHandle,
  exporting: () => boolean,
): Readonly<OpenEditor> {
  const editor = { handle, exporting, left: false, abandoned: false };
  editors.set(element, editor);
  return editor;
}
/** Why leaving this editor would lose something, or null once all of it is on disk. */
export async function whyVideoEditStays(element: Element): Promise<"unsaved" | "exporting" | null> {
  const editor = editors.get(element);
  if (!editor || !(await editor.handle.settled())) return "unsaved";
  return editor.exporting() ? "exporting" : null;
}
/** Whether the page can go away now without losing a change or a running export. */
export function mayUnloadVideoEdit(element: Element): boolean {
  const editor = editors.get(element);
  return Boolean(editor && isKept(editor.handle.state()) && !editor.exporting());
}
export function leaveVideoEdit(element: Element, abandoned: boolean) {
  const editor = editors.get(element);
  if (editor) Object.assign(editor, { left: true, abandoned });
}
