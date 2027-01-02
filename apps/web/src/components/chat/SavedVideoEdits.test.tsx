// @vitest-environment jsdom
import type { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { act, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ChatFileAttachment } from "~/types";
import { useViewerOverlay, useViewerOverlayStore } from "~/viewerOverlayStore";
import { ViewerOverlayHost } from "../ViewerOverlayHost";
import { ToastProvider } from "../ui/toast";
import { useMediaPreviews } from "./useMediaPreviews";
import { SavedVideoEdits } from "../media/SavedVideoEdits";
import { editVideo, resumeVideoEdit } from "../media/protectVideoSession";
import {
  draftEditKeys,
  interruptedVideoEdits,
  openVideoEdit,
  savedVideoEdits,
  setVideoEditDatabase,
} from "../media/videoEdits";
import { fakeVideoEditDisk } from "../media/videoEditStorage.testing";
import {
  buildAttachmentVideoPreview,
  buildExpandedImagePreview,
  type ExpandedImageItem,
} from "./ExpandedImagePreview";

vi.mock("@tanstack/react-router", () => ({ useParams: () => ({}) }));
const discard = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: discard }));
vi.mock("../ChatView.logic", () => ({ revokeBlobPreviewUrl: vi.fn() }));
vi.mock("~/state/entities", () => ({
  useProject: () => null,
  useThreadShell: () => null,
  useThreadProjection: () => null,
}));
vi.mock("./ViewerLinkedPane", () => ({
  ViewerLinkedPane: () => null,
  viewerLinkHeader: () => null,
}));
vi.mock("./ArtifactViewer", () => ({ ArtifactViewer: () => null }));
vi.mock("./ThreadArtifacts", () => ({
  ThreadArtifactStrip: () => null,
  useThreadViewables: () => [],
}));
vi.mock("~/fileContextMenu", () => ({
  useFileContextMenu: () => ({ capabilities: { editorIds: [] }, activate: vi.fn() }),
}));
vi.mock("~/editorPreferences", () => ({ usePreferredEditor: () => [null] }));
vi.mock("../media/MediaVideoPlayer", () => ({ MediaVideoPlayer: () => null }));
vi.mock("../media/MediaActions", () => ({
  MediaActions: ({ children }: { children: ReactNode }) => <>{children}</>,
  useMediaActions: () => ({ canReadMedia: true }),
}));
vi.mock("../../assets/assetUrls", () => ({
  useAssetUrlState: () => ({ _tag: "Loading" }),
  useAssetUrlRefresh: () => vi.fn(),
}));

const threadRef = { environmentId: "env" as EnvironmentId, threadId: "thread" as ThreadId };
const names = ["intro.mp4", "other.mp4"];
/** Two videos attached in the composer. They share a file name and have no lasting address. */
const attached = ["1", "2"].map((id) => ({
  type: "file" as const,
  id,
  name: "clip.mp4",
  mimeType: "video/mp4",
  sizeBytes: 4,
  file: new File(["clip " + id], "clip.mp4", { type: "video/mp4" }),
}));
function Conversation() {
  const { dialogs, setExpandedImage } = useMediaPreviews(threadRef);
  return (
    <>
      {names.map((name) => (
        <button
          key={name}
          onClick={() =>
            setExpandedImage({
              index: 0,
              images: [
                {
                  name,
                  src: "/" + name,
                  type: "video",
                  actionsSource: { name, kind: "video", src: "/" + name },
                },
              ],
            })
          }
        >
          {name}
        </button>
      ))}
      {attached.map((file) => (
        <button
          key={file.id}
          onClick={() => setExpandedImage(buildExpandedImagePreview([file], file.id)!)}
        >
          {"attachment " + file.id}
        </button>
      ))}
      {dialogs}
    </>
  );
}
/** A report with two videos in it, in the viewer. */
function Report({ onClose }: { onClose: () => void }) {
  const slots = useViewerOverlay({ open: true, title: "Ferry report", kind: "Report", onClose });
  return slots
    ? createPortal(
        names.map((name) => (
          <button key={name} onClick={() => editVideo({ name, src: "/" + name, type: "video" })}>
            {"edit " + name}
          </button>
        )),
        slots.content,
      )
    : null;
}
/** The shell, and the page of a thread that another machine can archive or delete. */
const App = ({ thread }: { thread: boolean }) => (
  <ToastProvider>
    {thread ? <Conversation /> : <p>This thread was deleted</p>}
    <ViewerOverlayHost renderThread={() => null} />
    <SavedVideoEdits />
  </ToastProvider>
);

let disk: ReturnType<typeof fakeVideoEditDisk>;
let close: () => Promise<void>;
let show: (thread: boolean) => Promise<void>;
let render: (page: ReactNode) => Promise<void>;
const scroll = Element.prototype.scrollIntoView;
// The viewer loads the editor on first use. On a busy runner that import alone
// can outlast the one second the first test waits for the editor to appear.
beforeAll(() => import("../media/VideoEditor"));
beforeEach(async () => {
  discard.mockReset();
  disk = fakeVideoEditDisk();
  setVideoEditDatabase(disk.factory);
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("source video")),
  );
  let url = 0;
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = () => "blob:" + ++url;
      static override revokeObjectURL = () => {};
    },
  );
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  show = (thread) => act(async () => root.render(<App thread={thread} />));
  render = (page) =>
    act(async () =>
      root.render(
        <ToastProvider>
          {page}
          <ViewerOverlayHost renderThread={() => null} />
          <SavedVideoEdits />
        </ToastProvider>,
      ),
    );
  close = async () => {
    await act(async () => root.unmount());
    box.remove();
  };
  await show(true);
});
afterEach(async () => {
  await close();
  Element.prototype.scrollIntoView = scroll;
  setVideoEditDatabase(undefined);
  vi.unstubAllGlobals();
});

const note = () => document.querySelector<HTMLInputElement>('[aria-label="Timed comment"]');
const cutNames = () => [...document.querySelectorAll(".ve-cut b")].map((b) => b.textContent);
async function click(label: string) {
  const find = () =>
    [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label,
    );
  await vi.waitFor(() => expect(find(), label).toBeDefined());
  await act(async () => find()!.click());
}
async function edit(name: string) {
  await click(name);
  await click("Edit video");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(note()).not.toBeNull();
  });
}
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(note(), text);
    note()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function addCut(name: string) {
  const input = document.querySelector<HTMLInputElement>('[aria-label="Add cuts"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["cut"], name)] });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const saved = () =>
  vi.waitFor(async () => {
    await act(async () => {});
    expect(document.querySelector("[data-video-save]")?.textContent).toBe("Saved on this device");
  });

it("keeps an edit when its thread is deleted elsewhere and opens it again without it", async () => {
  await edit("intro.mp4");
  await type("Bring the camera closer");
  await addCut("alternate.mp4");
  await saved();
  // The projection drops the thread: no navigation and no click asks first.
  await show(false);
  expect(note()).toBeNull();
  expect(document.body.textContent).toContain("Video edit saved");
  await click("Resume");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(note()).not.toBeNull();
  });
  expect(note()!.value).toBe("Bring the camera closer");
  expect(cutNames()).toEqual(["1 · intro.mp4", "2 · alternate.mp4"]);
  expect(useViewerOverlayStore.getState().active?.threadRef).toBeNull();
  expect(discard).not.toHaveBeenCalled();
  // The original can no longer be read, so the copy kept with the edit plays.
  const video = () => document.querySelector<HTMLVideoElement>(".ve-cut video")!;
  expect(video().getAttribute("src")).toBe("/intro.mp4");
  await act(async () => void video().dispatchEvent(new Event("error")));
  expect(video().getAttribute("src")).toMatch(/^blob:/);
});

it("brings back the insert and the last export", async () => {
  const cut = (id: string, file: string | null) => ({
    ...{ id, file, name: id + ".webm", duration: 2, size: "", prompt: "", notes: [] },
  });
  const earlier = await openVideoEdit(["/intro.mp4"]);
  earlier.save(
    {
      item: { name: "intro.mp4", src: "/intro.mp4", type: "video" },
      ...{ brief: "", cuts: [cut("source", null)], drafts: {}, selected: "source", time: 0 },
      insert: { cut: cut("title", "title"), at: 1, owner: "source" },
      output: "export",
    },
    new Map(["title", "export"].map((file) => [file, new Blob([file])])),
  );
  await earlier.close();
  await edit("intro.mp4");
  expect(document.querySelector(".ve-layer")?.getAttribute("src")).toMatch(/^blob:/);
  expect(document.querySelector('[aria-label="Export preview"]')?.getAttribute("src")).toMatch(
    /^blob:/,
  );
  await saved();
  expect(disk.edits()[0]).toMatchObject({ output: "export", insert: { at: 1 } });
});

it("offers an edit again at the next start when its thread took the editor away", async () => {
  await edit("intro.mp4");
  await type("Seen tomorrow");
  await saved();
  await show(false);
  await vi.waitFor(async () => expect(await interruptedVideoEdits()).toHaveLength(1));
  await show(true);
  await edit("intro.mp4");
  await click("Close editor");
  await vi.waitFor(async () => expect(await interruptedVideoEdits()).toEqual([]));
});

it("keeps the edits of two attachments with one name apart, and continues each", async () => {
  for (const id of ["1", "2"]) {
    await edit("attachment " + id);
    await type("note " + id);
    await saved();
    await click("Close");
  }
  await edit("attachment 1");
  expect(note()!.value).toBe("note 1");
  // From here on only the notices lead to the other edit.
  await show(false);
  await click("Resume");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(note()).not.toBeNull();
  });
  await click("Close editor");
  expect(note()).toBeNull();
  await click("Resume");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(note()).not.toBeNull();
  });
  expect(disk.edits().map((edit) => Object.values(edit.drafts))).toEqual(
    expect.arrayContaining([["note 1"], ["note 2"]]),
  );
  const videos = await Promise.all([...disk.files.values()].map((file) => file.size));
  expect(videos).toHaveLength(2);
});

it("asks before another resumed edit takes the place of one that is not saved", async () => {
  for (const name of names) {
    await edit(name);
    await type("first " + name);
    await saved();
    await click("Close");
  }
  await show(false);
  const [other, intro] = await savedVideoEdits();
  const settle = () =>
    vi.waitFor(async () => {
      await act(async () => {});
      expect(note()).not.toBeNull();
    });
  await act(async () => resumeVideoEdit(intro!));
  await settle();
  disk.full = "edits";
  await type("An hour of notes");
  discard.mockResolvedValueOnce(false);
  const opened = vi.fn();
  await act(async () => resumeVideoEdit(other!, opened));
  await vi.waitFor(() => expect(discard).toHaveBeenCalledTimes(1));
  await act(async () => {});
  expect(opened).not.toHaveBeenCalled();
  expect(note()!.value).toBe("An hour of notes");
  disk.full = null;
});

it("keeps the notice when the user stays with an unsaved edit in a thread", async () => {
  await edit("other.mp4");
  await type("Come back to this");
  await saved();
  await click("Close");
  const [other] = await savedVideoEdits();
  await edit("intro.mp4");
  disk.full = "edits";
  await type("An hour of notes");
  const opened = vi.fn();
  discard.mockResolvedValueOnce(false);
  await act(async () => resumeVideoEdit(other!, opened));
  await vi.waitFor(() => expect(discard).toHaveBeenCalledTimes(1));
  await act(async () => {});
  expect(opened).not.toHaveBeenCalled();
  expect(note()!.value).toBe("An hour of notes");
  discard.mockResolvedValueOnce(true);
  await act(async () => resumeVideoEdit(other!, opened));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(note()?.value).toBe("Come back to this");
  });
  expect(opened).toHaveBeenCalledTimes(1);
  // One question for one choice.
  expect(discard).toHaveBeenCalledTimes(2);
  disk.full = null;
});

it("finishes copying the video after the editor is closed, and only then says saved", async () => {
  let arrive = (_: Response) => {};
  vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (arrive = resolve)));
  await edit("attachment 1");
  await type("Closed early");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.querySelector("[data-video-save]")?.textContent).toContain("Copying");
  });
  await click("Close");
  expect(note()).toBeNull();
  expect(document.body.textContent).not.toContain("Video edit saved");
  await act(async () => arrive(new Response("source video")));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.body.textContent).toContain("Video edit saved");
  });
  expect(document.body.textContent).not.toContain("without one of its videos");
  expect(await disk.files.get(disk.edits()[0]!.cuts[0]!.file!)!.text()).toBe("source video");
});

it("says so when the video could not be copied", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
  await edit("intro.mp4");
  await type("Notes only");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.querySelector("[data-video-save]")?.textContent).toContain("not copied");
  });
  await click("Close");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.body.textContent).toContain("Video edit saved without one of its videos");
  });
});

it("keeps an edit whose only change is an export that was lost", async () => {
  const earlier = await openVideoEdit(["/intro.mp4"]);
  const source = { id: "source", file: null, name: "intro.mp4", duration: 2, size: "" };
  earlier.save(
    {
      item: { name: "intro.mp4", src: "/intro.mp4", type: "video" },
      ...{ brief: "", cuts: [{ ...source, prompt: "", notes: [] }], drafts: {}, insert: null },
      ...{ output: "lost", selected: "source", time: 0 },
    },
    new Map(),
  );
  await earlier.close();
  await edit("intro.mp4");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.querySelector("[data-video-save]")?.textContent).toContain("missing");
  });
  expect(disk.edits()).toHaveLength(1);
});

it("does not call an edit saved while its only video is still being copied", async () => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  await edit("attachment 1");
  await type("Too early");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.querySelector("[data-video-save]")?.textContent).toBe(
      "Notes saved. Copying the video…",
    );
  });
});

it("closes without a discard question and continues where it was left", async () => {
  await edit("intro.mp4");
  await type("Keep this shot");
  await saved();
  await click("Close editor");
  expect(note()).toBeNull();
  await click("Edit video");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(note()?.value).toBe("Keep this shot");
  });
  await click("Close");
  expect(useViewerOverlayStore.getState().active).toBeNull();
  // Another video starts clean; the first one's edit stays its own.
  await edit("other.mp4");
  expect(note()!.value).toBe("");
  expect(discard).not.toHaveBeenCalled();
  expect(disk.edits()).toHaveLength(1);
});

it("still asks before leaving something that could not be saved", async () => {
  await edit("intro.mp4");
  disk.full = "edits";
  await type("Not on disk");
  discard.mockResolvedValueOnce(false);
  await click("Close editor");
  expect(discard).toHaveBeenCalledTimes(1);
  expect(note()?.value).toBe("Not on disk");
});

const inEditor = () =>
  vi.waitFor(async () => {
    await act(async () => {});
    expect(note()).not.toBeNull();
  });

it("edits a report's video in front of the report, and Back returns to it as it was", async () => {
  const closed = vi.fn();
  await render(<Report onClose={closed} />);
  const inReport = () =>
    [...document.querySelectorAll("button")].find((b) => b.textContent === "edit intro.mp4");
  const before = inReport();
  before!.focus();
  await click("edit intro.mp4");
  await inEditor();
  await type("Slower here");
  await saved();
  await click("Back to Ferry report");
  expect(note()).toBeNull();
  expect(inReport()).toBe(before);
  expect(useViewerOverlayStore.getState().active?.title).toBe("Ferry report");
  await vi.waitFor(() => expect(document.activeElement).toBe(before));

  // The next video asks about this one while it cannot be saved, and stays out on "no".
  await click("edit intro.mp4");
  await inEditor();
  expect(note()!.value).toBe("Slower here");
  disk.full = "edits";
  await type("Not on disk");
  discard.mockResolvedValueOnce(false);
  await click("edit other.mp4");
  await vi.waitFor(() => expect(discard).toHaveBeenCalledTimes(1));
  expect(note()!.value).toBe("Not on disk");
  discard.mockResolvedValueOnce(true);
  await click("edit other.mp4");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(note()?.value).toBe("");
  });
  disk.full = null;
  expect(closed).not.toHaveBeenCalled();
  await click("Close");
  expect(closed).toHaveBeenCalledTimes(1);
  expect(useViewerOverlayStore.getState().active).toBeNull();
});

it("closes an editor with nothing in it when another edit opens", async () => {
  await edit("other.mp4");
  await type("Come back to this");
  await saved();
  await click("Close");
  const [other] = await savedVideoEdits();
  await edit("intro.mp4");
  await act(async () => resumeVideoEdit(other!));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(note()?.value).toBe("Come back to this");
  });
  expect(document.querySelectorAll('[aria-label="Video editor"]')).toHaveLength(1);
  expect(useViewerOverlayStore.getState().behind).toBeNull();
});

it("finds the edit of an unsent video again once the message is sent", async () => {
  const environmentId = "env" as EnvironmentId;
  const video = { id: "draft", name: "clip.mp4", mimeType: "video/mp4", sizeBytes: 4 };
  const unsent: ExpandedImageItem = {
    ...{ name: video.name, type: "video", src: null },
    file: new File(["clip"], video.name, { type: video.mimeType }),
    editKeys: draftEditKeys(video, { environmentId, attachmentId: "pending" }),
  };
  await act(async () => editVideo(unsent));
  await inEditor();
  await type("Cut the start");
  await saved();
  await click("Close");
  const sent = { ...video, type: "file", id: "thread-sent" } as ChatFileAttachment;
  await act(async () => editVideo(buildAttachmentVideoPreview(environmentId, sent)!.images[0]!));
  await inEditor();
  expect(note()!.value).toBe("Cut the start");
});
