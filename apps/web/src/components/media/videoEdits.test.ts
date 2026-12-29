import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { VideoEditContent, VideoEditStorage } from "./videoEdits";
import { memoryVideoEditStorage } from "./videoEditStorage.testing";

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

let disk: ReturnType<typeof memoryVideoEditStorage>;
beforeEach(() => {
  disk = memoryVideoEditStorage();
});
afterEach(() => vi.resetModules());

/** A new run of the app over the same disk: nothing of the last run's memory is left. */
async function startApp(storage: VideoEditStorage = disk.storage) {
  vi.resetModules();
  const app = await import("./videoEdits");
  app.setVideoEditStorage(storage);
  return app;
}

it("brings an edit back after the app is killed, without a close", async () => {
  const before = await startApp();
  const edit = await before.openVideoEdit("intro");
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
  const again = await after.openVideoEdit("intro");
  expect(again.restored?.cuts[0]?.notes[0]?.text).toBe("Bring the camera closer");
  expect(again.restored?.drafts).toEqual({ source: "And the int" });
  expect(await again.files.get("alt")?.text()).toBe("alternate cut");
  expect((await again.close())?.id).toBe(found[0]!.id);
  expect(await (await startApp()).interruptedVideoEdits()).toEqual([]);
});

it("keeps both windows' changes to one video and joins them on the next open", async () => {
  const app = await startApp();
  const first = await app.openVideoEdit("intro");
  first.save(content({ cuts: [cut("source", ["one"])], brief: "Short intro" }), new Map());
  await first.settled();
  const second = await app.openVideoEdit("intro");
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

  const joined = await app.openVideoEdit("intro");
  const texts = joined.restored!.cuts[0]!.notes.map((note) => note.text);
  expect(texts.toSorted()).toEqual(["from the first window", "from the second window", "one"]);
  expect(joined.restored!.brief).toContain("Short intro");
  expect(joined.restored!.brief).toContain("Keep the logo");
  // One insert plays; the other stays as a cut, with its file.
  expect([...joined.files.keys()].toSorted()).toEqual(["logo", "title"]);
  expect(await app.savedVideoEdits()).toHaveLength(1);
});

it("keeps the notes when a video does not fit, and says so", async () => {
  const app = await startApp({
    ...disk.storage,
    putFile: () => Promise.reject(new DOMException("Full", "QuotaExceededError")),
  });
  const edit = await app.openVideoEdit("intro");
  const cuts = [cut("source", ["Keep me"]), cut("huge", [], "huge")];
  edit.save(content({ cuts }), new Map([["huge", new Blob(["x"])]]));
  expect(await edit.settled()).toBe(false);
  expect(edit.state()).toBe("partial");
  const again = await (await startApp()).openVideoEdit("intro");
  expect(again.restored?.cuts[0]?.notes[0]?.text).toBe("Keep me");
});

it("removes an edit and its files only when it is deleted", async () => {
  const app = await startApp();
  const edit = await app.openVideoEdit("intro");
  edit.save(
    content({ cuts: [cut("source"), cut("b", [], "b")] }),
    new Map([["b", new Blob(["b"])]]),
  );
  await edit.settled();
  expect(disk.files.size).toBe(1);
  edit.save(null, new Map());
  await edit.settled();
  expect(await edit.close()).toBeNull();
  expect(await app.savedVideoEdits()).toEqual([]);
  expect(disk.files.size).toBe(0);
});
