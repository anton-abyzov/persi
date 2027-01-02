import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { VideoEditContent } from "./videoEdits";
import { fakeVideoEditDisk } from "./videoEditStorage.testing";

const item = { src: "/intro.webm", name: "intro.webm", type: "video" as const };
const cut = (id: string, notes: string[] = [], file: string | null = null) => ({
  id,
  name: id + ".webm",
  file,
  duration: 4,
  size: "640 × 360",
  prompt: "",
  notes: notes.map((text, i) => ({ id: text, time: i, text })),
});
const content = (changes: Partial<VideoEditContent> = {}): VideoEditContent => ({
  item,
  brief: "",
  cuts: [cut("source")],
  drafts: {},
  insert: null,
  output: null,
  selected: "source",
  time: 0,
  ...changes,
});

let disk: ReturnType<typeof fakeVideoEditDisk>;
beforeEach(() => {
  disk = fakeVideoEditDisk();
});
afterEach(() => vi.resetModules());

/** A new run of the app over the same disk: nothing of the last run's memory is left. */
async function startApp() {
  vi.resetModules();
  const app = await import("./videoEdits");
  app.setVideoEditDatabase(disk.factory);
  return app;
}

it("brings an edit back after the app is killed, without a close", async () => {
  const before = await startApp();
  const edit = await before.openVideoEdit(["intro"]);
  const files = new Map([["alt", new Blob(["alternate cut"])]]);
  edit.save(
    content({
      cuts: [cut("source", ["Bring the camera closer"]), cut("second", [], "alt")],
      drafts: { source: "And the int" },
    }),
    files,
  );
  expect(await edit.settled()).toBe(true);
  expect(await before.interruptedVideoEdits()).toEqual([]);

  const after = await startApp();
  const found = await after.interruptedVideoEdits();
  expect(found.map((one) => one.item.name)).toEqual(["intro.webm"]);
  const again = await after.openVideoEdit(["intro"]);
  expect(again.restored?.cuts[0]?.notes[0]?.text).toBe("Bring the camera closer");
  expect(again.restored?.drafts).toEqual({ source: "And the int" });
  expect(await again.files.get("alt")?.text()).toBe("alternate cut");
  expect((await again.close())?.id).toBe(found[0]!.id);
  expect(await (await startApp()).interruptedVideoEdits()).toEqual([]);
});

it("keeps both windows' changes to one video and joins them on the next open", async () => {
  const app = await startApp();
  const first = await app.openVideoEdit(["intro"]);
  first.save(content({ cuts: [cut("source", ["one"])], brief: "Short intro" }), new Map());
  await first.settled();
  const second = await app.openVideoEdit(["intro"]);
  first.save(
    content({
      cuts: [cut("source", ["one", "from the first window"])],
      insert: { cut: cut("title", [], "title"), at: 1, owner: "source" },
      brief: "Short intro",
    }),
    new Map([["title", new Blob(["title"])]]),
  );
  second.save(
    content({
      cuts: [cut("source", ["one", "from the second window"])],
      insert: { cut: cut("logo", [], "logo"), at: 2, owner: "source" },
      brief: "Keep the logo",
    }),
    new Map([["logo", new Blob(["logo"])]]),
  );
  await Promise.all([first.close(), second.close()]);
  expect(await app.savedVideoEdits()).toHaveLength(2);

  const joined = await app.openVideoEdit(["intro"]);
  const texts = joined.restored!.cuts[0]!.notes.map((note) => note.text);
  expect(texts.toSorted()).toEqual(["from the first window", "from the second window", "one"]);
  expect(joined.restored!.brief).toContain("Short intro");
  expect(joined.restored!.brief).toContain("Keep the logo");
  // One insert plays; the other stays as a cut, with its file.
  expect([...joined.files.keys()].toSorted()).toEqual(["logo", "title"]);
  expect(await app.savedVideoEdits()).toHaveLength(1);
});

it("keeps the notes when a video does not fit, and says so", async () => {
  const app = await startApp();
  disk.full = "files";
  const edit = await app.openVideoEdit(["intro"]);
  const cuts = [cut("source", ["Keep me"]), cut("huge", [], "huge")];
  edit.save(content({ cuts }), new Map([["huge", new Blob(["x"])]]));
  expect(await edit.settled()).toBe(false);
  expect(edit.state()).toBe("partial");
  const again = await (await startApp()).openVideoEdit(["intro"]);
  expect(again.restored?.cuts[0]?.notes[0]?.text).toBe("Keep me");
  // The video is gone, and the next run of the app does not call that saved.
  expect(again.state()).toBe("missing");
  again.save(again.restored, again.files);
  expect(await again.settled()).toBe(true);
  expect(again.state()).toBe("missing");
});

const video = (name: string) => new Map([[name, new Blob([name])]]);

it("puts back a file that another window dropped before it says saved", async () => {
  const app = await startApp();
  const first = await app.openVideoEdit(["intro"]);
  first.save(content({ output: "export one" }), video("export one"));
  await first.settled();
  const second = await app.openVideoEdit(["intro"]);
  second.save(content({ output: "export two" }), video("export two"));
  await second.settled();
  expect([...disk.files.keys()]).toEqual(["export two"]);
  first.save(content({ output: "export one", drafts: { source: "more" } }), video("export one"));
  expect(await first.settled()).toBe(true);
  expect([...disk.files.keys()].toSorted()).toEqual(["export one", "export two"]);
  await Promise.all([first.close(), second.close()]);
  const joined = await app.openVideoEdit(["intro"]);
  expect([joined.restored!.output, joined.restored!.cuts[1]!.file].toSorted()).toEqual([
    "export one",
    "export two",
  ]);
});

it("keeps a file whose edit is taken over while the file is being written", async () => {
  const app = await startApp();
  const first = await app.openVideoEdit(["intro"]);
  let second: ReturnType<typeof app.openVideoEdit> | undefined;
  // The other window opens the video after the record is written and before its file is.
  disk.committed = () => {
    disk.committed = null;
    second = app.openVideoEdit(["intro"]).then((edit) => {
      edit.save(content(), new Map());
      return edit;
    });
  };
  first.save(content({ output: "export" }), video("export"));
  expect(await first.settled()).toBe(true);
  await (await second!).close();
  await first.close();
  const joined = await app.openVideoEdit(["intro"]);
  expect(joined.restored?.output).toBe("export");
  expect(joined.files.has("export")).toBe(true);
});

it("prefers a video that is on disk to a newer one that was lost", async () => {
  const app = await startApp();
  const first = await app.openVideoEdit(["intro"]);
  first.save(content({ cuts: [cut("source", [], "copy")] }), video("copy"));
  await first.settled();
  await app.openVideoEdit(["intro"]);
  first.save(content({ cuts: [cut("source", ["note"], "copy")] }), video("copy"));
  await first.close();
  const { restored, close } = await app.openVideoEdit(["intro"]);
  await close();
  const newer = await app.openVideoEdit(["other"]);
  newer.save({ ...restored!, cuts: [cut("source", [], "never written")] }, new Map());
  await newer.close();
  const joined = await app.openVideoEdit(["intro", "other"]);
  expect(joined.restored!.cuts[0]!.file).toBe("copy");
  expect(joined.state()).toBe("saved");
});

it("does not bring a lost export or insert back as a cut that cannot play", async () => {
  const app = await startApp();
  const insert = (id: string) => ({ cut: cut(id, [], id), at: 1, owner: "source" });
  const good = await app.openVideoEdit(["intro"]);
  good.save(
    content({ output: "export", insert: insert("title") }),
    new Map([...video("export"), ...video("title")]),
  );
  await good.close();
  const newer = await app.openVideoEdit(["other"]);
  newer.save(content({ output: "lost export", insert: insert("lost title") }), new Map());
  await newer.close();
  const joined = await app.openVideoEdit(["intro", "other"]);
  expect(joined.restored).toMatchObject({ output: "export", insert: { cut: { file: "title" } } });
  expect(joined.restored!.cuts.map((one) => one.id)).toEqual(["source"]);
  expect(joined.state()).toBe("saved");
});

it("does not delete past the changes another window keeps in an edit of its own", async () => {
  const app = await startApp();
  const first = await app.openVideoEdit(["intro"]);
  first.save(content({ brief: "first" }), new Map());
  await first.settled();
  const second = await app.openVideoEdit(["intro"]);
  first.save(content({ brief: "first, more" }), new Map());
  await first.settled();
  expect(disk.edits()).toHaveLength(2);
  expect(await first.remove()).toBe("changed");
  expect(disk.edits()).toHaveLength(2);
  await Promise.all([first.close(), second.close()]);
});

it("does not call an edit saved after another window deleted it", async () => {
  const app = await startApp();
  const first = await app.openVideoEdit(["intro"]);
  first.save(content({ brief: "gone" }), new Map());
  await first.settled();
  const second = await app.openVideoEdit(["intro"]);
  expect(await second.remove()).toBe("deleted");
  expect(await first.close()).toBeNull();
  expect(disk.edits()).toEqual([]);
});

it("leaves a newer copy alone when an older window closes", async () => {
  const app = await startApp();
  const first = await app.openVideoEdit(["intro"]);
  first.save(content({ brief: "old" }), new Map());
  await first.settled();
  const second = await app.openVideoEdit(["intro"]);
  second.save(content({ brief: "old and new" }), new Map());
  await second.settled();
  await first.close();
  expect(disk.edits().map((edit) => [edit.brief, edit.open])).toEqual([["old and new", true]]);
  // Nor does it delete what it has not seen.
  expect(await first.remove()).toBe("changed");
  expect(disk.edits()).toHaveLength(1);
});

it("holds the page while a write or an export is under way", async () => {
  const app = await startApp();
  const edit = await app.openVideoEdit(["intro"]);
  const element = {} as Element;
  let exporting = false;
  app.registerVideoEditor(element, edit, () => exporting);
  edit.save(content(), new Map());
  expect(app.mayUnloadVideoEdit(element)).toBe(false);
  expect(await app.whyVideoEditStays(element)).toBeNull();
  expect(app.mayUnloadVideoEdit(element)).toBe(true);
  exporting = true;
  expect(app.mayUnloadVideoEdit(element)).toBe(false);
  expect(await app.whyVideoEditStays(element)).toBe("exporting");
});

it("gives the edit of an unsent video to the message it is sent with", async () => {
  const app = await startApp();
  const file = { name: "clip.mp4", sizeBytes: 4 };
  // Two different files can share a name and a size, so their edits stay apart.
  for (const id of ["a", "b"]) {
    const upload = { environmentId: "env", attachmentId: "pending-" + id };
    const draft = await app.openVideoEdit(app.draftEditKeys({ ...file, id }, upload));
    expect(draft.restored).toBeNull();
    draft.save(content({ brief: id }), new Map());
    await draft.close();
  }
  const open = async (attachmentId: string, named = file) => {
    const sources = [app.attachmentEditKey("env", attachmentId)];
    const edit = await app.openVideoEdit(sources, app.unsentEditKey(named));
    await edit.close();
    return edit.restored?.brief;
  };
  expect(await open("other", { ...file, sizeBytes: 5 })).toBeUndefined();
  // After a reload a draft is known by its upload alone.
  expect(await open("pending-b")).toBe("b");
  // Sending gives a file a new id. Each takes over one edit, the latest first.
  expect(await open("sent-1")).toBe("b");
  expect(await open("sent-1")).toBe("b");
  expect(await open("sent-2")).toBe("a");
  expect(await open("sent-3")).toBeUndefined();
});

it("removes an edit and its files only when it is deleted", async () => {
  const app = await startApp();
  const edit = await app.openVideoEdit(["intro"]);
  edit.save(
    content({ cuts: [cut("source"), cut("b", [], "b")] }),
    new Map([["b", new Blob(["b"])]]),
  );
  await edit.settled();
  expect(disk.files.size).toBe(1);
  expect(await edit.remove()).toBe("deleted");
  expect(await edit.close()).toBeNull();
  expect(await app.savedVideoEdits()).toEqual([]);
  expect(disk.files.size).toBe(0);
});
